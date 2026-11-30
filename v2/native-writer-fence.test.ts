import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProvider } from "./connectors/installed";
import { type ActionValue, createRuntime } from "./core";
import { installPackFactory, type PackDefinition } from "./installed";
import { recordPackContract } from "./pack-contract";
import { upgradePack } from "./pack-upgrade";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const name = { type: "string", title: "Name", minLength: 1 } as const;
const count = { type: "integer", title: "Count", minimum: 0 } as const;
const item = {
  name: "item",
  title: "Item",
  source: { kind: "native" },
  fields: { name: { ...name, required: true }, partner_id: { ...count, title: "Partner" } },
  workflow: {
    field: "status",
    title: "Status",
    initial: "draft",
    states: ["draft", "submitted"],
    transitions: [{ name: "submit_item", title: "Submit", from: "draft", to: "submitted" }],
    edit: { name: "edit_item", title: "Edit", states: ["draft"] },
  },
} as const;
const partner = {
  name: "partner",
  title: "Partner",
  source: { kind: "host", mapping: { name: "name" } },
  fields: { name },
} as const;

async function fixture() {
  if (!url) throw new Error("Dedicated integration database required");
  const directory = await mkdtemp(join(tmpdir(), "linchkit-writer-fence-"));
  const first = createDatabase(url);
  const peer = createDatabase(url);
  const namespace = crypto.randomUUID();
  const scope = crypto.randomUUID();
  const model = JSON.stringify([namespace, "item"]);
  const actor = { scope, kind: "session" as const, id: "operator", principalId: "operator" };
  const host: HostProvider = {
    scope,
    reader: {
      async describe() {
        return [{ name: "name", type: "char", valueType: "string", label: "Name", required: true }];
      },
      async read() {
        return null;
      },
      async readFor(_actor, id) {
        return { name: `Partner ${id}` };
      },
    },
  };
  const initial: PackDefinition = {
    name: "Native writer fence test",
    namespace,
    version: "1",
    entities: [item, partner],
    relations: [
      { from: "item", to: "partner", field: "partner_id", labelField: "name", title: "Partner" },
    ],
    flows: [
      {
        name: "submit",
        title: "Submit",
        description: "Submit an existing item",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: { id: name },
          additionalProperties: false,
        },
        steps: [
          { action: "submit_item", input: { id: { from: "id" } } },
          { action: "edit_item", input: { id: { from: "id" }, revision: 0, name: "Follow-up" } },
        ],
      },
    ],
  };
  const candidate = {
    ...initial,
    version: "2",
    entities: [
      { ...item, fields: { ...item.fields, count: { ...count, required: true } } },
      partner,
    ],
  } as const;
  async function activate(database: typeof first, definition: PackDefinition) {
    const { pack } = await installPackFactory(database, () => definition, host);
    await recordPackContract(database, definition);
    return createRuntime(pack, { ...actor, grants: pack.operations.map(({ name }) => name) });
  }
  async function close() {
    await Promise.allSettled([
      first.close(),
      peer.close(),
      rm(directory, { recursive: true, force: true }),
    ]);
  }
  try {
    await migrateDatabase(first);
    const old = await activate(first, initial);
    const modulePath = join(directory, "pack.ts");
    await Bun.write(
      modulePath,
      `export function createPack(){return ${JSON.stringify(candidate)}}`,
    );
    return {
      first,
      peer,
      namespace,
      scope,
      model,
      old,
      initial,
      candidate,
      activate,
      close,
      upgrade: (version = initial.version) =>
        upgradePack({
          database: peer,
          modulePath,
          host,
          expectedVersion: version,
          backfills: [{ entity: "item", field: "count", value: 7 }],
        }),
      stored: (id: string) => createRecordStore(peer).read({ scope, model, id }),
      async events() {
        return (
          await peer.client`select record_id, kind from linchkit_native_record_events
          where namespace=${namespace}`
        ).map(({ record_id, kind }) => [record_id, kind]);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function createItem(
  runtime: Fixture["old"],
  values: Record<string, ActionValue> = { name: "Existing" },
) {
  const created = await runtime.invoke("create_item", values);
  if (!created.ok) throw new Error(`Item create failed: ${created.error}`);
  return created.report.record;
}

function holdNativeRow({ first, scope, model }: Fixture, id: string) {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transaction = first.client.begin(async (tx) => {
    const sql = tx as unknown as typeof first.client;
    await sql`select id from linchkit_native_records where scope=${scope} and model=${model}
      and id=${id} for update`;
    locked.resolve();
    await release.promise;
  });
  return {
    locked: Promise.race([locked.promise, transaction]),
    release: release.resolve,
    transaction,
  };
}

async function waitForNamespaceLock(
  { peer, namespace }: Fixture,
  mode: "ShareLock" | "ExclusiveLock",
  granted: boolean,
) {
  const key = JSON.stringify(["linchkit:pack-contract:v1", namespace]);
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const [row] = await peer.client`select 1 from pg_locks
      where locktype='advisory' and objsubid=1 and mode=${mode} and granted=${granted}
        and classid::bigint = (hashtextextended(${key}, 0) >> 32) & 4294967295
        and objid::bigint = hashtextextended(${key}, 0) & 4294967295`;
    if (row) return;
    await Bun.sleep(10);
  }
  throw new Error(`Namespace lock did not reach ${mode} (granted=${granted})`);
}

test.skipIf(!url)("obsolete native writers stay fenced after compatible admissions", async () => {
  const context = await fixture();
  const { old, peer, activate, initial, candidate, stored, upgrade, events } = context;
  try {
    const original = await createItem(old);
    const base = await activate(peer, { ...initial, version: "1.1" });
    await createItem(old, { name: "Compatible in-flight writer" });
    expect(await upgrade("1.1")).toMatchObject({ status: "applied", updatedRecords: 2 });
    const upgraded = await activate(peer, candidate);
    const current = await activate(peer, { ...candidate, version: "3" });
    const previousEvents = await events();

    for (const stale of [old, base, upgraded]) {
      expect(await stale.invoke("submit_item", { id: original })).toEqual({
        ok: false,
        error: "model_changed",
      });
    }
    expect(await upgraded.invoke("create_item", { name: "Stale", count: 1 })).toEqual({
      ok: false,
      error: "model_changed",
    });
    expect(await old.invoke("create_item", { name: "Missing required count" })).toEqual({
      ok: false,
      error: "model_changed",
    });
    expect(await old.invoke("edit_item", { id: original, revision: 0, name: "Stale" })).toEqual({
      ok: false,
      error: "model_changed",
    });
    await expect(activate(peer, candidate)).rejects.toThrow("version");
    expect(await events()).toEqual(previousEvents);
    expect((await stored(original))?.values).toEqual({
      name: "Existing",
      count: 7,
      status: "draft",
    });
    expect(await current.invoke("create_item", { name: "Current", count: 3 })).toMatchObject({
      ok: true,
    });
  } finally {
    await context.close();
  }
});

test.skipIf(!url)(
  "a queued obsolete writer checks the contract after a backfill commits",
  async () => {
    const context = await fixture();
    const { old, stored, upgrade, events } = context;
    let rowLock: ReturnType<typeof holdNativeRow> | undefined;
    const pending: Promise<unknown>[] = [];
    try {
      const id = await createItem(old);
      rowLock = holdNativeRow(context, id);
      await rowLock.locked;
      const release = upgrade();
      pending.push(release);
      await waitForNamespaceLock(context, "ExclusiveLock", true);
      const stale = old.invoke("create_item", { name: "Queued" });
      pending.push(stale);
      await waitForNamespaceLock(context, "ShareLock", false);
      rowLock.release();
      expect(await release).toMatchObject({ status: "applied", updatedRecords: 1 });
      expect(await stale).toEqual({ ok: false, error: "model_changed" });
      expect((await stored(id))?.values.count).toBe(7);
      expect(await events()).toEqual([[id, "created"]]);
    } finally {
      rowLock?.release();
      await Promise.allSettled([...pending, rowLock?.transaction]);
      await context.close();
    }
  },
);

test.skipIf(!url)(
  "a linked native Flow takes the writer lock before its snapshot row lock",
  async () => {
    const context = await fixture();
    const { old, stored, upgrade, events } = context;
    let rowLock: ReturnType<typeof holdNativeRow> | undefined;
    const pending: Promise<unknown>[] = [];
    try {
      const id = await createItem(old, { name: "Existing", partner_id: 1 });
      const untouched = await createItem(old, { name: "Untouched" });
      const first = { request_key: "first" };
      const second = { request_key: "second" };
      expect(await old.invoke("start_flow_submit", { ...first, id })).toMatchObject({ ok: true });
      expect(await old.invoke("start_flow_submit", { ...second, id: untouched })).toMatchObject({
        ok: true,
      });
      rowLock = holdNativeRow(context, id);
      await rowLock.locked;
      const advance = old.invoke("advance_flow_submit", { ...first, revision: 0 });
      pending.push(advance);
      await waitForNamespaceLock(context, "ShareLock", true);
      const release = upgrade();
      pending.push(release);
      await waitForNamespaceLock(context, "ExclusiveLock", false);
      rowLock.release();

      expect(await advance).toMatchObject({
        ok: true,
        report: { output: { revision: 2, receipts: [{ status: "applied" }] } },
      });
      expect(await release).toMatchObject({ status: "applied", updatedRecords: 2 });
      expect((await stored(id))?.values).toMatchObject({ count: 7, status: "submitted" });
      expect(await old.invoke("advance_flow_submit", { ...second, revision: 0 })).toEqual({
        ok: false,
        error: "model_changed",
      });
      expect(await old.invoke("read_flow_submit", second)).toMatchObject({
        ok: true,
        report: { output: { revision: 0, receipts: [] } },
      });
      expect((await stored(untouched))?.values).toMatchObject({ count: 7, status: "draft" });
      expect((await events()).filter(([, kind]) => kind === "transitioned")).toEqual([
        [id, "transitioned"],
      ]);
    } finally {
      rowLock?.release();
      await Promise.allSettled([...pending, rowLock?.transaction]);
      await context.close();
    }
  },
);
