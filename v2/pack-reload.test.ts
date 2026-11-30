import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createRuntime, type IndustryPack } from "./core";
import { createPackReloader } from "./pack-reload";
import { createHostRecordAction } from "./sdk";
import type { Database } from "./storage/database";

async function until(predicate: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for a pack update");
}

test("dependency edits activate atomically while invalid updates keep the prior model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lk-pack-reload-"));
  const entry = join(dir, "pack.ts"),
    fields = join(dir, "fields.ts");
  const writeFields = async (quantity: object, extra: object = {}) => {
    await writeFile(
      `${fields}.new`,
      `export const fields=${JSON.stringify({ quantity, ...extra })}`,
    );
    await rename(`${fields}.new`, fields);
  };
  const qty = { type: "integer", title: "Quantity", required: true };
  const template = `import {fields} from "./fields"; import {basename} from "node:path";
  export function createPack(){ return {name:basename(import.meta.dir), namespace:"warehouse", version:"1", entities:[{name:"material",title:"Material",source:{kind:"native"},fields}]}; }`;
  const packs: IndustryPack[] = [];
  const errors: Error[] = [];
  let watcher: Awaited<ReturnType<typeof createPackReloader>> | undefined;
  try {
    await writeFields(qty);
    await writeFile(entry, template);
    watcher = await createPackReloader({
      database: {} as Database,
      modulePath: entry,
      onActivate: (pack) => packs.push(pack),
      onError: (e) => errors.push(e),
    });
    expect(packs).toHaveLength(1);
    expect(packs[0]?.name).toBe(basename(dir));
    const optional = { type: "string", title: "Inspection lot" } as const;
    await writeFields(qty, { inspection_lot: optional });
    await until(() => packs.length === 2);
    expect(
      packs[1]?.operations.find((op) => op.name === "read_material")?.outputSchema?.properties
        .inspection_lot,
    ).toEqual(optional);
    expect(
      packs[0]?.operations.find((op) => op.name === "read_material")?.outputSchema?.properties
        .inspection_lot,
    ).toBeUndefined();
    const changes = [
      [qty, {}],
      [{ ...qty, type: "string" }, { inspection_lot: optional }],
      [qty, { inspection_lot: { ...optional, required: true } }],
      [qty, { inspection_lot: optional, code: { ...optional, required: true } }],
      [{ ...qty, minimum: 1 }, { inspection_lot: optional }],
    ] as const;
    for (const [quantity, extra] of changes) {
      const before = errors.length;
      await writeFields(quantity, extra);
      await until(() => errors.length > before);
      expect(errors.at(-1)?.message).toContain("migration");
      expect(packs).toHaveLength(2);
    }
    await writeFile(fields, "export const fields = [");
    await until(() => errors.length === 6);
    expect(packs).toHaveLength(2);
    const fixed = { ...optional, title: "Corrected label" };
    await writeFields(qty, { inspection_lot: fixed });
    await until(() => packs.length === 3);
    expect(
      packs[2]?.operations.find((op) => op.name === "read_material")?.outputSchema?.properties
        .inspection_lot,
    ).toEqual(fixed);
    await writeFile(entry, template.replace("./fields", "./next-fields"));
    await until(() => errors.length === 7);
    await writeFile(join(dir, "next-fields.ts"), await Bun.file(fields).text());
    await until(() => packs.length === 4);
    await watcher.close();
    await writeFields(qty);
    await Bun.sleep(350);
    expect(errors).toHaveLength(7);
  } finally {
    await watcher?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("a running invocation keeps its code snapshot and both packs share SDK identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lk-active-snapshot-"));
  const entry = join(dir, "pack.ts");
  const helper = join(dir, "behavior.ts");
  const gate = Promise.withResolvers<void>();
  const database = { pending: gate.promise, sdk: createHostRecordAction } as unknown as Database;
  const packs: IndustryPack[] = [];
  let watcher: Awaited<ReturnType<typeof createPackReloader>> | undefined;
  try {
    await writeFile(helper, 'export const version = "1"');
    const sdk = Bun.fileURLToPath(new URL("./sdk.ts", import.meta.url));
    await writeFile(
      entry,
      `
      import {createHostRecordAction} from ${JSON.stringify(sdk)};
      import {version} from "./behavior.ts";
      export function createPack({database}) {
        if (database.sdk !== createHostRecordAction) throw new Error("Unexpected SDK identity");
        return {name:"Test",version,operations:[{
          name:"probe", title:"Probe", description:"Read the captured behavior", input:{name:"record",label:"Record"},
          async inspect(actor,record) {
            await database.pending;
            return {record,summary:version,findings:[]};
          }
        }]};
      }
    `,
    );
    watcher = await createPackReloader({
      database,
      modulePath: entry,
      onActivate: (pack) => packs.push(pack),
    });
    const failPack = (): never => {
      throw new Error("Expected a live snapshot");
    };
    const call = (pack: IndustryPack) =>
      createRuntime(pack, { scope: "test", grants: ["probe"] }).invoke("probe", { record: "one" });
    const inflight = call(packs.at(0) ?? failPack());
    await writeFile(helper, 'export const version = "2"');
    await until(() => packs.length === 2);
    gate.resolve();
    expect(await inflight).toMatchObject({ ok: true, modelVersion: "1", report: { summary: "1" } });
    expect(await call(packs.at(1) ?? failPack())).toMatchObject({
      ok: true,
      modelVersion: "2",
      report: { summary: "2" },
    });
  } finally {
    gate.resolve();
    await watcher?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
