import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createRuntime } from "./core";
import { type EntityDefinition, entityOperations } from "./entities";
import { hostedHandler } from "./hosted";
import { createIdentityStore, sessionCookie } from "./identity";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";
import { nativeRecords } from "./storage/schema";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!url)(
  "native collection pages only the acting organization's authorized records",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const database = createDatabase(url);
    const origin = new URL("http://localhost:3855");
    try {
      await migrateDatabase(database);
      const pack = await installedPack(
        database,
        Bun.fileURLToPath(new URL("./templates/workflow.ts", import.meta.url)),
      );
      const handle = hostedHandler({ database, origin, pack, revision: "test" });
      const org = crypto.randomUUID();
      const identity = createIdentityStore(database.orm, origin);
      async function login(scope: string, username: string, grants: string[]) {
        const account = { organization: scope, username, password: crypto.randomUUID() };
        await identity.bootstrap({ ...account, grants });
        const credential = await identity.signIn(account);
        if (!credential) throw new Error("test login failed");
        return sessionCookie(credential, { origin }).split(";")[0] ?? "";
      }
      const reader = await login(org, "reader", ["read_material"]);
      const other = await login(crypto.randomUUID(), "reader", ["read_material"]);
      const denied = await login(org, "user", ["create_material"]);
      const write = createRuntime(pack, { scope: org, grants: ["create_material"] });
      for (let i = 0; i < 26; i++)
        expect(
          (await write.invoke("create_material", { label: `material ${i}`, quantity: i })).ok,
        ).toBe(true);
      const query = (cookie: string, search = "") =>
        handle(
          new Request(new URL(`/api/collections/read_material${search}`, origin), {
            headers: { cookie },
          }),
        );
      const first = await (await query(reader)).json();
      expect(first.records.length).toBe(25);
      expect(first.records[0]).toMatchObject({ quantity: 25, status: "draft" });
      const next = await (await query(reader, `?cursor=${first.nextCursor}`)).json();
      expect(next.nextCursor).toBeNull();
      expect(next.records).toHaveLength(1);
      expect(next.records[0].quantity).toBe(0);
      const submitter = createRuntime(pack, { scope: org, grants: ["submit_material"] });
      expect((await submitter.invoke("submit_material", { id: next.records[0].id })).ok).toBe(true);
      const pending = await (await query(reader, "?state=pending")).json();
      expect(pending.records.map((row: { id: string }) => row.id)).toEqual([next.records[0].id]);
      expect(pending.nextCursor).toBeNull();
      expect((await query(reader, "?state=outside-model")).status).toBe(400);
      expect((await (await query(other)).json()).records).toEqual([]);
      expect((await query(denied)).status).toBe(404);
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "initial-state collections include authorized legacy rows without a state",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const database = createDatabase(url);
    const origin = new URL("http://localhost:3855");
    try {
      await migrateDatabase(database);
      const scope = crypto.randomUUID();
      const records = createRecordStore(database);
      const entity: EntityDefinition = {
        name: "parcel",
        title: "Parcel",
        source: { kind: "native" },
        fields: {
          label: { type: "string", title: "Label", required: true },
          depot: { type: "integer", title: "Depot" },
        },
        policy: { row: { kind: "field", field: "depot", grants: { depot_north: [1] } } },
        workflow: {
          field: "status",
          title: "Status",
          initial: "draft",
          states: ["draft", "pending"],
          stateLabels: { draft: "Draft", pending: "Pending" },
          transitions: [{ name: "send_parcel", title: "Send", from: "draft", to: "pending" }],
        },
      };
      const pack = {
        name: "legacy_collection_test",
        version: "1",
        operations: entityOperations(entity, {
          namespace: "legacy_collection_test",
          records,
          hostFor: () => undefined,
        }),
      };
      for (const [id, organization, depot, state] of [
        ["legacy", scope, 1, undefined],
        ["draft", scope, 1, "draft"],
        ["pending", scope, 1, "pending"],
        ["hidden", scope, 2, undefined],
        ["foreign", crypto.randomUUID(), 1, undefined],
        ["null-state", scope, 1, null],
      ] as const) {
        // Historical fixtures include a malformed JSON null that current actions reject.
        await database.orm.insert(nativeRecords).values({
          scope: organization,
          model: '["legacy_collection_test","parcel"]',
          id,
          values: sql`${JSON.stringify({ label: id, depot, ...(state !== undefined && { status: state }) })}::jsonb`,
        });
      }
      const grants = ["read_parcel", "depot_north"];
      const runtime = createRuntime(pack, { scope, grants });
      expect(await runtime.invoke("read_parcel", { id: "legacy" })).toMatchObject({
        report: { output: { status: "draft" } },
      });
      expect(await runtime.invoke("read_parcel", { id: "null-state" })).toEqual({
        ok: false,
        error: "invalid_output",
      });
      const identity = createIdentityStore(database.orm, origin);
      const account = { organization: scope, username: "reader", password: crypto.randomUUID() };
      await identity.bootstrap({ ...account, grants });
      const credential = await identity.signIn(account);
      if (!credential) throw new Error("Test authentication failed");
      const cookie = sessionCookie(credential, { origin }).split(";")[0] ?? "";
      const handle = hostedHandler({ database, origin, pack, revision: "test" });
      const page = async (state: string) => {
        const response = await handle(
          new Request(new URL(`/api/collections/read_parcel?state=${state}`, origin), {
            headers: { cookie },
          }),
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      const draft = await page("draft");
      expect(draft.records.map((record: { id: string }) => record.id).sort()).toEqual([
        "draft",
        "legacy",
      ]);
      expect(draft.records.every((record: { status: string }) => record.status === "draft")).toBe(
        true,
      );
      expect(draft.nextCursor).toBeNull();
      const pending = await page("pending");
      expect(pending.records.map((record: { id: string }) => record.id)).toEqual(["pending"]);
    } finally {
      await database.close();
    }
  },
);
