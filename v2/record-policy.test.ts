import { expect, test } from "bun:test";
import { type Actor, createRuntime } from "./core";
import { type EntityDefinition, entityOperations } from "./entities";
import { hostedHandler } from "./hosted";
import { createIdentityStore, sessionCookie } from "./identity";
import { bindRecordRules } from "./record-rules";
import { createDatabase, type Database } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";

const definition: EntityDefinition = {
  name: "parcel",
  title: "Parcel",
  source: { kind: "native" },
  fields: {
    label: { type: "string", title: "Label", required: true },
    depot: { type: "integer", title: "Depot", required: true },
    rate: { type: "number", title: "Rate" },
  },
  workflow: {
    field: "status",
    title: "Status",
    initial: "draft",
    states: ["draft", "sent"],
    transitions: [{ name: "send_parcel", title: "Send", from: "draft", to: "sent" }],
    edit: { name: "amend_parcel", title: "Amend", states: ["draft"] },
  },
  policy: {
    row: { kind: "field", field: "depot", grants: { depot_north: [1], depot_south: [2] } },
    fields: { rate: { read: ["parcel_rate_read"], write: ["parcel_rate_write"] } },
  },
};

function environment(database: Database) {
  return {
    namespace: "policy_test",
    records: createRecordStore(database),
    hostFor: () => undefined,
  };
}

function runtimeOf(database: Database, actor: Actor, entity = definition) {
  return createRuntime(
    {
      name: "policy_test",
      version: "1",
      operations: entityOperations(entity, environment(database)),
    },
    actor,
  );
}

const actions = ["create_parcel", "read_parcel", "amend_parcel", "send_parcel"];

test("catalog limits write inputs and read outputs independently", async () => {
  const db = createDatabase("postgres://localhost/unused");
  try {
    const catalog = (grant: string) =>
      runtimeOf(db, { scope: "testing", grants: [...actions, "depot_north", grant] }).catalog;
    const canRead = catalog("parcel_rate_read");
    expect(
      canRead.find((op) => op.name === "create_parcel")?.inputSchema.properties,
    ).not.toHaveProperty("rate");
    expect(
      canRead.find((op) => op.name === "read_parcel")?.outputSchema?.properties,
    ).toHaveProperty("rate");
    const canWrite = catalog("parcel_rate_write");
    expect(
      canWrite.find((op) => op.name === "amend_parcel")?.inputSchema.properties,
    ).toHaveProperty("rate");
    expect(
      canWrite.find((op) => op.name === "amend_parcel")?.outputSchema?.properties,
    ).not.toHaveProperty("rate");
    const unknownField: EntityDefinition = {
      ...definition,
      policy: { row: { kind: "field", field: "missing", grants: { depot_north: [1] } } },
    };
    expect(() => entityOperations(unknownField, environment(db))).toThrow(/policy/i);
  } finally {
    await db.close();
  }
});

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "native rules prevent creation, edits and transitions with invalid values",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    try {
      await migrateDatabase(db);
      const scope = crypto.randomUUID();
      const env = environment(db);
      const rules = bindRecordRules(
        [{ id: "positive_rate", entity: "parcel", field: "rate", minimum: 1 }],
        [definition],
      );
      const pack = {
        name: "policy_test",
        version: "1",
        operations: entityOperations(definition, { ...env, rules }),
      };
      const runtime = createRuntime(pack, {
        scope,
        grants: [...actions, "depot_north", "parcel_rate_write"],
      });
      expect(
        await runtime.invoke("create_parcel", { label: "Invalid", depot: 1, rate: 0 }),
      ).toMatchObject({ error: "invalid_input" });
      const id = "historical";
      await env.records.create({
        scope,
        model: '["policy_test","parcel"]',
        id,
        values: { label: "Parcel", depot: 1, rate: 0 },
      });
      expect(await runtime.invoke("read_parcel", { id })).toMatchObject({
        report: { output: { status: "draft", revision: 0 } },
      });
      expect(await runtime.invoke("send_parcel", { id })).toMatchObject({ error: "invalid_input" });
      expect(
        await runtime.invoke("amend_parcel", { id, revision: 0, label: "Still invalid" }),
      ).toMatchObject({ error: "invalid_input" });
      expect(await runtime.invoke("amend_parcel", { id, revision: 0, rate: 1 })).toMatchObject({
        report: { output: { label: "Parcel", revision: 1 } },
      });
      expect(await runtime.invoke("send_parcel", { id })).toMatchObject({
        report: { output: { status: "sent" } },
      });
    } finally {
      await db.close();
    }
  },
);

test.skipIf(!url)(
  "native actions check prior and proposed scopes before modifying a record",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    try {
      await migrateDatabase(db);
      const scope = crypto.randomUUID();
      const as = (...grants: string[]) => runtimeOf(db, { scope, grants: [...actions, ...grants] });
      const north = as("depot_north", "parcel_rate_write");
      const south = as("depot_south");
      const reader = as("depot_north", "parcel_rate_read");
      expect(await north.invoke("create_parcel", { label: "Far away", depot: 2 })).toMatchObject({
        error: "record_unavailable",
      });
      const created = await north.invoke("create_parcel", {
        label: "Parcel 1",
        depot: 1,
        rate: 50,
      });
      if (!created.ok) throw new Error("Parcel was not created");
      const id = created.report.record;
      expect(created.report.output).not.toHaveProperty("rate");
      expect(await south.invoke("read_parcel", { id })).toMatchObject({
        error: "record_unavailable",
      });
      expect(await south.invoke("amend_parcel", { id, revision: 5, label: "Guess" })).toMatchObject(
        { error: "record_unavailable" },
      );
      expect(await north.invoke("amend_parcel", { id, revision: 0, depot: 2 })).toMatchObject({
        error: "record_unavailable",
      });
      expect(await reader.invoke("amend_parcel", { id, revision: 0, rate: 200 })).toMatchObject({
        error: "invalid_input",
      });
      expect(await north.invoke("amend_parcel", { id, revision: 0, rate: 75 })).toMatchObject({
        report: { output: { depot: 1, revision: 1 } },
      });
      const hidden = await north.invoke("read_parcel", { id });
      if (!hidden.ok) throw new Error("Parcel was not readable");
      expect(hidden.report.output).not.toHaveProperty("rate");
      expect(hidden.report.creationDifferences).toBeUndefined();
      expect(await reader.invoke("read_parcel", { id })).toMatchObject({
        report: {
          output: { rate: 75, status: "draft" },
          creationDifferences: [{ field: "rate", before: 50, now: 75 }],
        },
      });
      expect(await south.invoke("send_parcel", { id })).toMatchObject({
        error: "record_unavailable",
      });
      expect(await north.invoke("send_parcel", { id })).toMatchObject({
        report: { output: { status: "sent" } },
      });
    } finally {
      await db.close();
    }
  },
);

test.skipIf(!url)(
  "a principal owns keyed native creates and legacy unowned rows stay unavailable",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    try {
      await migrateDatabase(db);
      const scope = crypto.randomUUID();
      const entity: EntityDefinition = { ...definition, policy: { row: { kind: "owner" } } };
      const actor = (principalId: string, kind: Actor["kind"], id: string) =>
        runtimeOf(db, { scope, grants: actions, principalId, kind, id }, entity);
      const owner = actor("alice", "session", "alice-login");
      const ownerAgent = actor("alice", "agent", "delegation");
      const outsider = actor("bob", "session", "bob-login");
      const input = { label: "Alice's parcel", depot: 1, request_key: "private" };
      const created = await owner.invoke("create_parcel", input);
      if (!created.ok) throw new Error("Parcel was not created");
      const id = created.report.record;
      expect(created.report.output).not.toHaveProperty("_owner_principal_id");
      expect(await owner.invoke("create_parcel", input)).toMatchObject({ report: { record: id } });
      expect(await outsider.invoke("read_parcel", { id })).toMatchObject({
        error: "record_unavailable",
      });
      expect(await ownerAgent.invoke("read_parcel", { id })).toMatchObject({
        report: { record: id },
      });
      await createRecordStore(db).create({
        scope,
        model: '["policy_test","parcel"]',
        id: "legacy",
        values: { label: "Unowned", depot: 1 },
      });
      expect(await owner.invoke("read_parcel", { id: "legacy" })).toMatchObject({
        error: "record_unavailable",
      });
    } finally {
      await db.close();
    }
  },
);

test.skipIf(!url)(
  "hosted collections apply row access before pagination and scope cursors",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const database = createDatabase(url);
    const origin = new URL("http://localhost:3855");
    try {
      await migrateDatabase(database);
      const scope = crypto.randomUUID();
      const identity = createIdentityStore(database.orm, origin);
      const account = { organization: scope, username: "reader", password: crypto.randomUUID() };
      await identity.bootstrap({ ...account, grants: ["read_parcel", "depot_north"] });
      const credential = await identity.signIn(account);
      if (!credential) throw new Error("Test authentication failed");
      const cookie = sessionCookie(credential, { origin }).split(";")[0] ?? "";
      const pack = {
        name: "policy_test",
        version: "1",
        operations: entityOperations(definition, environment(database)),
      };
      const handle = hostedHandler({ database, origin, pack, revision: "test" });
      const create = createRuntime(pack, {
        scope,
        grants: [...actions, "depot_north", "depot_south"],
      });
      const stored = await createRecordStore(database).create({
        scope,
        model: '["policy_test","parcel"]',
        id: "wrong-type",
        values: { label: "Invalid", depot: "1" },
      });
      if ("conflict" in stored) throw new Error("Unexpected duplicate in test data");
      for (let index = 0; index < 26; index++) {
        const row = await create.invoke("create_parcel", { label: `Parcel ${index}`, depot: 1 });
        if (!row.ok) throw new Error("Failed to seed a visible parcel");
      }
      let hiddenId = "";
      for (let index = 0; index < 26; index++) {
        const row = await create.invoke("create_parcel", { label: `Hidden ${index}`, depot: 2 });
        if (!row.ok) throw new Error("Failed to seed a hidden parcel");
        hiddenId = row.report.record;
      }
      const page = async (cursor?: string) => {
        const url = new URL("/api/collections/read_parcel", origin);
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await handle(new Request(url, { headers: { cookie } }));
        expect(response.status).toBe(200);
        return response.json();
      };
      const first = await page();
      expect(first.records).toHaveLength(25);
      expect(first.records[0]).toMatchObject({ label: "Parcel 25" });
      const next = await page(first.nextCursor);
      expect(next.records).toEqual([
        { id: expect.any(String), label: "Parcel 0", depot: 1, status: "draft", revision: 0 },
      ]);
      expect(next.nextCursor).toBeNull();
      expect(await page(hiddenId)).toEqual({ records: [], nextCursor: null });
      expect(await page("wrong-type")).toEqual({ records: [], nextCursor: null });
    } finally {
      await database.close();
    }
  },
);
