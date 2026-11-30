import { expect, test } from "bun:test";
import type { HostReader } from "./connectors/host";
import { type Actor, createRuntime } from "./core";
import { type EntityDefinition, entityOperations } from "./entities";
import { actorForNativeFlowCreate } from "./native-create";
import type { BoundRelation } from "./relations";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const model = JSON.stringify(["create_retry", "note"]);
const note: EntityDefinition = {
  name: "note",
  title: "Note",
  source: { kind: "native" },
  fields: { label: { type: "string", title: "Label", required: true } },
};

async function withRecords(
  run: (fixture: {
    scope: string;
    records: ReturnType<typeof createRecordStore>;
    actor(id: string, grants?: string[]): Actor;
  }) => Promise<void>,
) {
  if (!url) throw new Error("Dedicated database required");
  const database = createDatabase(url);
  const scope = crypto.randomUUID();
  try {
    await migrateDatabase(database);
    await run({
      scope,
      records: createRecordStore(database),
      actor: (id, grants = ["create_note"]) => ({
        scope,
        id,
        principalId: id,
        kind: "session",
        grants,
      }),
    });
  } finally {
    await database.close();
  }
}

function create(operations: ReturnType<typeof entityOperations>, actor: Actor) {
  const runtime = createRuntime({ name: "Notes", version: "1", operations }, actor);
  return (input: { label: string; request_key: string; category_id?: number }) =>
    runtime.invoke("create_note", input);
}

function linkedNotes(
  records: ReturnType<typeof createRecordStore>,
  readFor: NonNullable<HostReader["readFor"]>,
) {
  const relation: BoundRelation = {
    from: "note",
    field: "category_id",
    to: "category",
    labelField: "label",
    hostField: "name",
    title: "Channel",
  };
  return entityOperations(
    {
      ...note,
      fields: {
        ...note.fields,
        category_id: { type: "integer", title: "Channel", required: true, minimum: 1 },
      },
    },
    {
      namespace: "create_retry",
      records,
      relations: new Map([[note.name, [relation]]]),
      hostFor: () => ({ describe: async () => [], read: async () => null, readFor }),
    },
  );
}

test.skipIf(!url)("an independent actor can reuse a native creation key", async () => {
  await withRecords(async ({ scope, actor, records }) => {
    const operations = entityOperations(note, {
      namespace: "create_retry",
      records,
      hostFor: () => undefined,
    });
    const first = create(operations, actor("first"));
    const second = create(operations, actor("second"));
    const args = { label: "Office supplies", request_key: "intake-001" };
    const original = await first(args);
    const independent = await second(args);
    if (!original.ok || !independent.ok) throw new Error("Expected both actors to create a note");
    expect(independent.report.record).not.toBe(original.report.record);
    expect(await first(args)).toEqual(original);
    expect(await second({ ...args, label: "Changed" })).toEqual({
      ok: false,
      error: "record_conflict",
    });
    expect((await records.list({ scope, model, cursor: null })).ids).toHaveLength(2);
  });
});

test.skipIf(!url)("an older native creation can only be replayed with read access", async () => {
  await withRecords(async ({ scope, actor, records }) => {
    const operations = entityOperations(note, {
      namespace: "create_retry",
      records,
      hostFor: () => undefined,
    });
    const old = create(operations, { scope, grants: ["create_note"] });
    const args = { label: "Older order", request_key: "old-001" };
    const original = await old(args);
    if (!original.ok) throw new Error("Expected a legacy note");
    expect(await create(operations, actor("creator"))(args)).toEqual({
      ok: false,
      error: "record_conflict",
    });
    const authorized = create(operations, actor("reader", ["create_note", "read_note"]));
    expect(await authorized(args)).toEqual(original);
    await records.edit({
      scope,
      model,
      id: original.report.record,
      revision: 0,
      patch: { label: "Edited order" },
      state: { field: "status", initial: "draft", expected: "draft" },
    });
    expect(await authorized(args)).toMatchObject({
      report: { record: original.report.record, output: { label: "Edited order" } },
    });
    expect(await authorized({ ...args, label: "Different order" })).toEqual({
      ok: false,
      error: "record_conflict",
    });
    expect((await records.list({ scope, model, cursor: null })).ids).toHaveLength(1);
  });
});

test.skipIf(!url)(
  "only internal flow creation keeps the original generated request key",
  async () => {
    await withRecords(async ({ scope, actor, records }) => {
      const operations = entityOperations(note, {
        namespace: "create_retry",
        records,
        hostFor: () => undefined,
      });
      const old = create(operations, { scope, grants: ["create_note"] });
      const args = { label: "Old flow order", request_key: "d".repeat(64) };
      const original = await old(args);
      if (!original.ok) throw new Error("Expected a flow note made before the upgrade");
      const identity = actor("flow-owner");
      expect(await create(operations, actorForNativeFlowCreate(identity))(args)).toEqual(original);
      expect(await create(operations, identity)(args)).toEqual({
        ok: false,
        error: "record_conflict",
      });
      expect((await records.list({ scope, model, cursor: null })).ids).toEqual([
        original.report.record,
      ]);
    });
  },
);

test.skipIf(!url)(
  "a committed linked creation can be retried when its host is unavailable",
  async () => {
    await withRecords(async ({ scope, actor, records }) => {
      let availability: "online" | "denied" | "offline" = "online";
      const operations = linkedNotes(records, async () => {
        if (availability === "offline") throw new Error("Host unavailable");
        return availability === "online" ? { name: "Warehouse" } : null;
      });
      const submit = create(operations, actor("creator", ["create_note", "read_category"]));
      const args = { label: "Linked order", category_id: 12, request_key: "linked-001" };
      const original = await submit(args);
      if (!original.ok) throw new Error("Expected the original linked note to be committed");
      for (const state of ["denied", "offline"] as const) {
        availability = state;
        const retried = await submit(args);
        if (!retried.ok)
          throw new Error(`Expected a replay with host ${state}, got ${retried.error}`);
        expect(retried.report).toMatchObject({
          record: original.report.record,
          relations: [{ status: state === "denied" ? "unavailable" : "unreachable" }],
        });
        expect(retried.report.output).toEqual({ id: original.report.record, label: args.label });
      }
      expect(await submit({ ...args, request_key: "different-key" })).toEqual({
        ok: false,
        error: "host_unavailable",
      });
      expect((await records.list({ scope, model, cursor: null })).ids).toHaveLength(1);
    });
  },
);

test.skipIf(!url)("a legacy replay cannot confirm an inaccessible relation", async () => {
  await withRecords(async ({ scope, actor, records }) => {
    let visible = true;
    const operations = linkedNotes(records, async (_, id) =>
      visible && id === 12 ? { name: "Warehouse" } : null,
    );
    const args = { label: "Legacy linked order", category_id: 12, request_key: "legacy-link" };
    const former = actorForNativeFlowCreate(actor("former", ["create_note", "read_category"]));
    const original = await create(operations, former)(args);
    if (!original.ok) throw new Error("Expected a legacy linked order");
    const replay = create(
      operations,
      actor("reader", ["create_note", "read_note", "read_category"]),
    );
    expect(await replay(args)).toEqual(original);
    visible = false;
    for (const category_id of [12, 99]) {
      expect(await replay({ ...args, category_id })).toEqual({
        ok: false,
        error: "record_conflict",
      });
    }
    expect((await records.list({ scope, model, cursor: null })).ids).toEqual([
      original.report.record,
    ]);
  });
});
