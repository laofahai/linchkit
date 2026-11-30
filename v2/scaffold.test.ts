import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!url)(
  "install fresh native and host projects and upgrade an existing native record",
  async () => {
    if (!url) throw new Error("Dedicated integration database required");
    const dir = await mkdtemp(join(tmpdir(), "linchkit-scaffold-"));
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    const actor = { scope, grants: ["create_material", "read_material", "read_category"] };
    function scaffold(mode: string) {
      return Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          Bun.fileURLToPath(new URL("./scaffold.ts", import.meta.url)),
          join(dir, mode),
          mode,
        ],
        { stdout: "ignore", stderr: "ignore" },
      ).exited;
    }
    try {
      await migrateDatabase(database);
      expect(await scaffold("native")).toBe(0);
      expect(await scaffold("native")).not.toBe(0);
      expect(await scaffold("host")).toBe(0);
      expect(await scaffold("extension")).toBe(0);
      const path = join(dir, "native", "pack.ts");
      const v2Path = join(dir, "native", "revision.ts");
      await Bun.write(
        v2Path,
        `
      import {createPack as previous} from "./pack";
      export function createPack() {
        const pack=previous(), [material]=pack.entities;
        return {...pack,version:"2",entities:[{...material,fields:{...material.fields,note:{title:"备注",type:"string"}}}]};
      }
    `,
      );
      const first = createRuntime(await installedPack(database, path), actor);
      const input = { label: "样品", quantity: 0, request_key: "intake-1" };
      const created = await first.invoke("create_material", input);
      expect(created).toMatchObject({
        ok: true,
        report: { output: { label: "样品", quantity: 0 } },
      });
      if (!created.ok) throw new Error("Expected a persisted record");
      const id = created.report.record;
      expect(await first.invoke("create_material", input)).toEqual(created);
      expect(await first.invoke("create_material", { ...input, quantity: 3 })).toMatchObject({
        ok: false,
      });
      const upgraded = await installedPack(database, v2Path);
      expect(await createRuntime(upgraded, actor).invoke("read_material", { id })).toMatchObject({
        ok: true,
        modelVersion: "2",
        report: { output: { id, label: "样品", quantity: 0 } },
      });
      expect(
        await createRuntime(upgraded, { ...actor, scope: "elsewhere" }).invoke("read_material", {
          id,
        }),
      ).toMatchObject({ ok: false });
      let hostName = "供应商";
      const connection = {
        scope,
        reader: {
          async describe() {
            return [
              {
                name: "name",
                type: "char",
                valueType: "string" as const,
                label: "Name",
                required: true,
              },
            ];
          },
          async read(id: number) {
            return id === 7 ? { name: hostName, internal_note: "private" } : null;
          },
        },
      };
      const host = await installedPack(database, join(dir, "host", "pack.ts"), connection);
      const runtime = createRuntime(host, actor);
      expect(runtime.catalog.map((op) => op.name)).toEqual(["read_category"]);
      const result = await runtime.invoke("read_category", { id: 7 });
      if (!result.ok) throw new Error("Expected host record");
      expect(result.report.output).toEqual({ id: 7, label: hostName });
      hostName = "承运商";
      expect(await runtime.invoke("read_category", { id: 7 })).toMatchObject({
        ok: true,
        report: { output: { id: 7, label: hostName } },
      });
      const extension = await installedPack(
        database,
        join(dir, "extension", "pack.ts"),
        connection,
      );
      const both = createRuntime(extension, {
        ...actor,
        grants: ["read_category", "create_category_note", "read_category_note"],
      });
      const note = await both.invoke("create_category_note", {
        category_id: 7,
        note: "Deliver before noon",
      });
      if (!note.ok) throw new Error("Expected a local note");
      expect(await both.invoke("read_category_note", { id: note.report.record })).toMatchObject({
        ok: true,
        report: { output: { category_id: 7, note: "Deliver before noon" } },
      });
      expect(await both.invoke("read_category", { id: 7 })).toMatchObject({
        ok: true,
        report: { output: { label: "承运商" } },
      });
    } finally {
      await database.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
