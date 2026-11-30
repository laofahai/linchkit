import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { hostedApplication } from "./hosted-application";
import type { PackDefinition } from "./installed";
import { upgradePack } from "./pack-upgrade";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

async function fixture() {
  if (!url) throw new Error("Dedicated integration database required");
  const dir = await mkdtemp(join(tmpdir(), "linchkit-backfill-"));
  const database = createDatabase(url);
  const peer = createDatabase(url);
  const namespace = crypto.randomUUID();
  const actor = {
    scope: crypto.randomUUID(),
    grants: ["create_item", "read_item", "checked.read"],
  };
  const entity = {
    name: "item",
    title: "Item",
    source: { kind: "native" },
    fields: {
      name: { type: "string", title: "Name", required: true },
      count: { type: "integer", title: "Count", minimum: 0 },
    },
  } as const;
  const next = {
    ...entity,
    policy: { row: { kind: "tenant" }, fields: { checked: { read: ["checked.read"] } } },
    fields: {
      ...entity.fields,
      count: { ...entity.fields.count, required: true },
      checked: { type: "boolean", title: "Checked", required: true },
    },
  } as const;
  const initial = { namespace, name: "Items", version: "1", entities: [entity] };
  const candidate = { ...initial, version: "2", entities: [next] };
  const backfills = [
    { entity: "item", field: "count", value: 10 },
    { entity: "item", field: "checked", value: false },
  ] as const;
  let moduleNumber = 0;
  async function write(pack: PackDefinition) {
    const modulePath = join(dir, `pack-${moduleNumber++}.ts`);
    await Bun.write(modulePath, `export function createPack(){return ${JSON.stringify(pack)}}`);
    return modulePath;
  }
  const basePath = await write(initial);
  const candidatePath = await write(candidate);
  function activate(modulePath: string) {
    return hostedApplication({
      database,
      modulePath,
      watch: false,
      settings: () => ({ origin: new URL("http://localhost"), revision: "test" }),
    });
  }
  function stored(id: string, scope = actor.scope) {
    return createRecordStore(database).read({
      scope,
      model: JSON.stringify([namespace, "item"]),
      id,
    });
  }
  return {
    database,
    peer,
    namespace,
    actor,
    write,
    initial,
    entity,
    next,
    candidate,
    basePath,
    candidatePath,
    backfills,
    activate,
    stored,
    async close() {
      await Promise.all([
        database.close(),
        peer.close(),
        rm(dir, { recursive: true, force: true }),
      ]);
    },
  };
}

async function add(
  context: Awaited<ReturnType<typeof fixture>>,
  input: Record<string, unknown>,
  scope = context.actor.scope,
) {
  const app = await context.activate(context.basePath);
  try {
    const created = await createRuntime(app.initialPack, { ...context.actor, scope }).invoke(
      "create_item",
      input,
    );
    if (!created.ok || !created.report.record) throw new Error("Record creation failed");
    return created.report.record;
  } finally {
    await app.close();
  }
}

test.skipIf(!url)(
  "a required field release fills missing values across scopes once and preserves creation evidence",
  async () => {
    const context = await fixture();
    const {
      database,
      peer,
      activate,
      basePath,
      actor,
      namespace,
      candidatePath,
      backfills,
      stored,
    } = context;
    try {
      await migrateDatabase(database);
      const missing = await add(context, { name: "Bag", request_key: "bag" });
      const otherScope = crypto.randomUUID();
      const legacy = await add(context, { name: "Tin", count: 0, request_key: "tin" }, otherScope);
      const model = JSON.stringify([namespace, "item"]);
      await database.client`update linchkit_native_records set creation_values=null where scope=${otherScope} and model=${model} and id=${legacy}`;
      await expect(activate(candidatePath)).rejects.toThrow("requires a migration");
      const options = { database, modulePath: candidatePath, expectedVersion: "1", backfills };
      const releases = await Promise.all([
        upgradePack(options),
        upgradePack({ ...options, database: peer, backfills: [...backfills].reverse() }),
      ]);
      expect(releases.map(({ status }) => status).sort()).toEqual(["already_applied", "applied"]);
      expect(releases.map(({ updatedRecords }) => updatedRecords).sort()).toEqual([0, 2]);
      expect(await stored(missing)).toMatchObject({
        values: { name: "Bag", count: 10, checked: false },
        creationValues: { name: "Bag" },
      });
      expect((await stored(missing))?.creationValues).toEqual({ name: "Bag" });
      expect((await stored(legacy, otherScope))?.values).toEqual({
        name: "Tin",
        count: 0,
        checked: false,
      });
      expect((await stored(legacy, otherScope))?.creationValues).toEqual({
        name: "Tin",
        count: 0,
        _baseline_unknown: true,
      });
      await expect(activate(basePath)).rejects.toThrow("requires a migration");
      await expect(
        upgradePack({
          ...options,
          backfills: [{ entity: "item", field: "count", value: 99 }, backfills[1]],
        }),
      ).rejects.toThrow("Expected active pack version");
      const app = await activate(candidatePath);
      try {
        const runtime = createRuntime(app.initialPack, actor);
        expect(await runtime.invoke("read_item", { id: missing })).toMatchObject({
          ok: true,
          report: { output: { name: "Bag", count: 10, checked: false } },
        });
        const noFieldRead = createRuntime(app.initialPack, { ...actor, grants: ["read_item"] });
        const result = await noFieldRead.invoke("read_item", { id: missing });
        expect(result).toMatchObject({ ok: true, report: { output: { name: "Bag", count: 10 } } });
        if (result.ok) expect(result.report.output).not.toHaveProperty("checked");
        expect(
          await runtime.invoke("create_item", {
            name: "Bag",
            count: 10,
            checked: false,
            request_key: "bag",
          }),
        ).toMatchObject({ ok: false, error: "record_conflict" });
        expect(await runtime.invoke("create_item", { name: "New bag", count: 10 })).toMatchObject({
          ok: false,
          error: "invalid_input",
        });
      } finally {
        await app.close();
      }
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)("a required field release rejects a row access predicate field", async () => {
  const context = await fixture();
  const { database, entity, initial, write, activate } = context;
  try {
    await migrateDatabase(database);
    const old = {
      ...entity,
      policy: { row: { kind: "field", field: "count", grants: { "count.read": [10] } } },
    } as const;
    const current = await write({ ...initial, entities: [old] });
    const app = await activate(current);
    await app.close();
    const modulePath = await write({
      ...initial,
      version: "2",
      entities: [
        { ...old, fields: { ...old.fields, count: { ...old.fields.count, required: true } } },
      ],
    });
    await expect(
      upgradePack({
        database,
        modulePath,
        expectedVersion: "1",
        backfills: [context.backfills[0]],
      }),
    ).rejects.toThrow("Backfill requires a scalar field outside row access and host relations");
  } finally {
    await context.close();
  }
});

test.skipIf(!url)(
  "an invalid release leaves the current contract and every historical row intact",
  async () => {
    const context = await fixture();
    const { database, stored, write, candidate, backfills, next, basePath, activate } = context;
    try {
      await migrateDatabase(database);
      const missing = await add(context, { name: "Bag" });
      const existing = await add(context, { name: "Tin", count: 2 });
      const options = {
        database,
        modulePath: context.candidatePath,
        expectedVersion: "1",
        backfills,
      };
      await expect(upgradePack({ ...options, expectedVersion: "old" })).rejects.toThrow(
        "Expected active pack version",
      );
      await expect(upgradePack({ ...options, backfills: [backfills[0]] })).rejects.toThrow(
        "requires an explicit backfill",
      );
      await expect(
        upgradePack({
          ...options,
          backfills: [{ entity: "item", field: "count", value: -1 }, backfills[1]],
        }),
      ).rejects.toThrow("Invalid backfill literal");
      const invalidPolicy = await write({
        ...candidate,
        entities: [
          {
            ...next,
            policy: { row: { kind: "tenant" }, fields: { nonexistent: { read: ["count.read"] } } },
          },
        ],
      });
      await expect(upgradePack({ ...options, modulePath: invalidPolicy })).rejects.toThrow(
        "Invalid native record policy",
      );
      const invalidRule = await write({
        ...candidate,
        rules: [{ id: "minimum_count", entity: "item", field: "count", minimum: 5 }],
      });
      await expect(upgradePack({ ...options, modulePath: invalidRule })).rejects.toThrow(
        "Historical record violates a candidate record rule",
      );
      expect((await stored(missing))?.values).toEqual({ name: "Bag" });
      expect((await stored(existing))?.values).toEqual({ name: "Tin", count: 2 });
      const old = await activate(basePath);
      await old.close();
      expect(await upgradePack(options)).toMatchObject({
        status: "applied",
        updatedRecords: 2,
      });
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)(
  "the old pack cannot start after its optional field becomes required",
  async () => {
    const context = await fixture();
    const { database, entity, initial, write, basePath, activate } = context;
    try {
      await migrateDatabase(database);
      await add(context, { name: "Bag" });
      const modulePath = await write({
        ...initial,
        version: "2",
        entities: [
          {
            ...entity,
            fields: { ...entity.fields, count: { ...entity.fields.count, required: true } },
          },
        ],
      });
      await expect(activate(modulePath)).rejects.toThrow("requires a migration");
      await upgradePack({
        database,
        modulePath,
        expectedVersion: "1",
        backfills: [context.backfills[0]],
      });
      await expect(activate(basePath)).rejects.toThrow("requires a migration");
      const app = await activate(modulePath);
      await app.close();
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)("a database failure in a later backfill rolls back earlier updates", async () => {
  const context = await fixture();
  const { actor, database, entity, initial, stored, write, activate } = context;
  try {
    await migrateDatabase(database);
    const crate = { ...entity, name: "crate", title: "Crate" };
    const basePath = await write({ ...initial, entities: [entity, crate] });
    const old = await activate(basePath);
    const runtime = createRuntime(old.initialPack, {
      ...actor,
      grants: [...actor.grants, "create_crate"],
    });
    const item = await runtime.invoke("create_item", { name: "Bag" });
    const createdCrate = await runtime.invoke("create_crate", { name: "Crate" });
    await old.close();
    if (!item.ok || !item.report.record || !createdCrate.ok)
      throw new Error("Record creation failed");
    const modulePath = await write({
      ...initial,
      version: "2",
      entities: [
        {
          ...entity,
          fields: { ...entity.fields, count: { ...entity.fields.count, required: true } },
        },
        {
          ...crate,
          fields: { ...crate.fields, label: { type: "string", title: "Label", required: true } },
        },
      ],
    });
    await expect(
      upgradePack({
        database,
        modulePath,
        expectedVersion: "1",
        backfills: [context.backfills[0], { entity: "crate", field: "label", value: "\0" }],
      }),
    ).rejects.toThrow("unsupported Unicode escape sequence");
    expect((await stored(item.report.record))?.values).toEqual({ name: "Bag" });
    const restored = await activate(basePath);
    await restored.close();
  } finally {
    await context.close();
  }
});
