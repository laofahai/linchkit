import { expect, test } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { hostedApplication } from "./hosted-application";
import { installedPack, installPackFactory, type PackDefinition } from "./installed";
import { assertCompatible, recordPackContract } from "./pack-contract";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test("ordinary activation cannot weaken the required flag on a persisted field", () => {
  const entity = {
    name: "asset",
    title: "Asset",
    source: { kind: "native" },
    fields: { serial: { type: "string", title: "Serial", required: true } },
  } as const;
  const current = { name: "Assets", version: "2", entities: [entity] };
  const obsolete = {
    ...current,
    version: "1",
    entities: [{ ...entity, fields: { serial: { ...entity.fields.serial, required: false } } }],
  };
  expect(() => assertCompatible(current, obsolete)).toThrow("requires a migration");
});

test("adding a protected optional field preserves the existing field access contract", () => {
  const field = { type: "string", title: "Name" } as const;
  const entity = {
    name: "asset",
    title: "Asset",
    source: { kind: "native" },
    fields: { constructor: field },
  } as const;
  const base = { name: "Base", version: "1", entities: [entity] };
  const next: PackDefinition = {
    ...base,
    entities: [
      {
        ...entity,
        fields: { ...entity.fields, lot: field },
        policy: { row: { kind: "tenant" }, fields: { lot: { read: ["read_lot"] } } },
      },
    ],
  };
  expect(() => assertCompatible(base, next)).not.toThrow();
  expect(() =>
    assertCompatible(next, {
      ...next,
      entities: [{ ...entity, fields: { ...entity.fields, lot: field } }],
    }),
  ).toThrow("requires a migration");
});

test.skipIf(!url)(
  "cold and watched activations protect old rows and serialize conflicting pack upgrades",
  async () => {
    if (!url) throw new Error("Dedicated integration database required");
    const dir = await mkdtemp(join(tmpdir(), "linchkit-contract-"));
    const database = createDatabase(url);
    const peer = createDatabase(url);
    const namespace = crypto.randomUUID();
    const actor = { scope: crypto.randomUUID(), grants: ["create_material", "read_material"] };
    async function moduleFile(version: string, type = "integer", extra?: string) {
      const fields = {
        qty: { type, title: "Quantity", required: true },
        ...(extra ? { [extra]: { type: "string", title: extra } } : {}),
      };
      const definition = {
        name: "Materials",
        namespace,
        version,
        entities: [{ name: "material", title: "Material", source: { kind: "native" }, fields }],
      };
      const path = join(dir, `${version}.ts`);
      await Bun.write(path, `export function createPack(){return ${JSON.stringify(definition)}}`);
      return path;
    }
    function activate(modulePath: string, watch = false, connection = database) {
      return hostedApplication({
        database: connection,
        modulePath,
        watch,
        settings: () => ({ origin: new URL("http://localhost"), revision: "test" }),
      });
    }
    try {
      await migrateDatabase(database);
      const initial = await moduleFile("initial");
      const broken = await moduleFile("broken", "string");
      const a = await moduleFile("a", "integer", "lot");
      const b = await moduleFile("b", "integer", "serial");
      // Simulate a legacy installation which predates persisted contracts.
      const legacy = await installedPack(database, initial);
      const result = await createRuntime(legacy, actor).invoke("create_material", { qty: 24 });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("Record creation failed");
      await expect(activate(broken)).rejects.toThrow("Historical record requires a migration");
      const baseline = await activate(initial);
      await baseline.close();
      const candidates = await Promise.allSettled([activate(a), activate(b, false, peer)]);
      expect(
        candidates
          .map((candidate) =>
            candidate.status === "fulfilled" ? "active" : candidate.reason.message,
          )
          .sort(),
      ).toEqual(["Persisted model change requires a migration", "active"].sort());
      for (const candidate of candidates)
        if (candidate.status === "fulfilled") await candidate.value.close();
      await expect(activate(initial, false, peer)).rejects.toThrow("requires a migration");
      await expect(activate(broken, true, peer)).rejects.toThrow("requires a migration");
      const path = candidates[0]?.status === "fulfilled" ? a : b;
      const restored = await activate(path, true, peer);
      try {
        expect(
          await createRuntime(restored.initialPack, actor).invoke("read_material", {
            id: result.report.record,
          }),
        ).toMatchObject({ ok: true, report: { output: { qty: 24 } } });
      } finally {
        await restored.close();
      }
    } finally {
      await Promise.all([
        database.close(),
        peer.close(),
        rm(dir, { recursive: true, force: true }),
      ]);
    }
  },
);

test.skipIf(!url)("first admission requires a workflow state on current rows only", async () => {
  if (!url) throw new Error("Dedicated integration database required");
  const db = createDatabase(url);
  const workflow = {
    field: "status",
    title: "Status",
    initial: "draft",
    states: ["draft", "approved"],
    transitions: [{ name: "approve_item", title: "Approve", from: "draft", to: "approved" }],
  };
  const entity = {
    name: "item",
    title: "Item",
    source: { kind: "native" as const },
    fields: { qty: { type: "integer" as const, title: "Quantity", required: true } },
  };
  const pack: PackDefinition = { name: crypto.randomUUID(), version: "1", entities: [entity] };
  const upgraded = { ...pack, entities: [{ ...entity, workflow }] };
  const originalWorkflow = { ...upgraded, name: crypto.randomUUID() };
  const actor = { scope: crypto.randomUUID(), grants: ["create_item", "read_item"] };
  try {
    await migrateDatabase(db);
    for (const definition of [pack, originalWorkflow]) {
      const installed = await installPackFactory(db, () => definition);
      const runtime = createRuntime(installed.pack, actor);
      const created = await runtime.invoke("create_item", { qty: 1 });
      expect(created.ok).toBe(true);
    }
    // Ordinary entities have no persisted state. Workflow entities store their
    // initial state in the current row but not in the original creation inputs.
    await expect(recordPackContract(db, upgraded)).rejects.toThrow(
      "Historical workflow state requires a migration",
    );
    await recordPackContract(db, originalWorkflow);
  } finally {
    await db.close();
  }
});

test.skipIf(!url)(
  "a superseded watched pack cannot reserve fields while waiting for admission",
  async () => {
    if (!url) throw new Error("Dedicated integration database required");
    const directory = await mkdtemp(join(tmpdir(), "lk-superseded-pack-"));
    const modulePath = join(directory, "pack.ts");
    const database = createDatabase(url);
    const peer = createDatabase(url);
    const namespace = crypto.randomUUID();
    const origin = new URL("http://localhost");
    const candidateLoaded = Promise.withResolvers<void>();
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    let lock: Promise<unknown> | undefined;
    let application: Awaited<ReturnType<typeof hostedApplication>> | undefined;
    async function save(version: string, additionalField?: string) {
      const pack = {
        name: "Materials",
        namespace,
        version,
        entities: [
          {
            name: "material",
            title: "Material",
            source: { kind: "native" },
            fields: {
              qty: { type: "integer", title: "Quantity", required: true },
              ...(additionalField && {
                [additionalField]: { type: "string", title: additionalField },
              }),
            },
          },
        ],
      };
      await Bun.write(
        `${modulePath}.new`,
        `export function createPack(){return ${JSON.stringify(pack)}}`,
      );
      await rename(`${modulePath}.new`, modulePath);
    }
    try {
      await migrateDatabase(database);
      await save("1");
      application = await hostedApplication({
        database,
        modulePath,
        watch: true,
        settings(pack) {
          if (pack.version === "2") candidateLoaded.resolve();
          return { origin, revision: "test" };
        },
      });
      lock = peer.client.begin(async (tx) => {
        const sql = tx as unknown as typeof peer.client;
        await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["linchkit:pack-contract:v1", namespace])}, 0))`;
        lockHeld.resolve();
        await releaseLock.promise;
      });
      await Promise.race([lockHeld.promise, lock]);
      await save("2", "temporary_lot");
      await candidateLoaded.promise;
      await save("3", "final_lot");
      releaseLock.resolve();
      await lock;

      const observed = new Set<string>();
      let active = "";
      for (let n = 0; n < 70; n++) {
        const response = await application.fetch(new Request(new URL("/version", origin)));
        active = (await response.json()).version;
        observed.add(active);
        if (active === "3") break;
        await Bun.sleep(25);
      }
      expect(active).toBe("3");
      expect(observed.has("2")).toBe(false);
    } finally {
      releaseLock.resolve();
      await Promise.allSettled([lock, application?.close()]);
      await Promise.all([
        database.close(),
        peer.close(),
        rm(directory, { recursive: true, force: true }),
      ]);
    }
  },
);
