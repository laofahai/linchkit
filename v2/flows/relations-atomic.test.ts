import { expect, test } from "bun:test";
import { createRuntime } from "../core";
import { installPackFactory } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const namespace = "atomic_linked_test";
const name = { type: "string", title: "Name", minLength: 1 } as const;
const customer = { type: "integer", title: "Customer", minimum: 1 } as const;
const inputSchema = {
  type: "object",
  required: ["name", "customer_id"],
  properties: { name, customer_id: customer },
  additionalProperties: false,
} as const;

async function fixture() {
  if (!url) throw new Error("Dedicated PostgreSQL required");
  const first = createDatabase(url);
  const peer = createDatabase(url);
  const scope = crypto.randomUUID();
  let pause: (() => Promise<boolean>) | undefined;
  const host = {
    scope,
    reader: {
      describe: async () => [
        { name: "name", type: "char", valueType: "string" as const, label: "Name", required: true },
      ],
      read: async () => null,
      async readFor(_actor: unknown, id: number) {
        const wait = pause;
        pause = undefined;
        if ((await wait?.()) === false) return null;
        return { name: `Customer ${id}` };
      },
    },
  };
  const factory = () =>
    ({
      name: "Atomic linked orders",
      namespace,
      version: "1",
      entities: [
        {
          name: "order",
          title: "Order",
          source: { kind: "native" },
          fields: {
            name: { ...name, required: true },
            customer_id: { ...customer, required: true },
          },
          workflow: {
            field: "status",
            title: "Status",
            states: ["draft", "submitted"],
            initial: "draft",
            transitions: [
              { name: "submit_order", title: "Submit", from: "draft", to: "submitted" },
            ],
            edit: { name: "edit_order", title: "Edit", states: ["draft"] },
          },
        },
        {
          name: "customer",
          title: "Customer",
          source: { kind: "host", mapping: { name: "name" } },
          fields: { name },
        },
      ],
      relations: [
        {
          from: "order",
          to: "customer",
          field: "customer_id",
          labelField: "name",
          title: "Customer",
        },
      ],
      flows: [
        {
          name: "open_order",
          title: "Open order",
          description: "Create and submit an order",
          inputSchema,
          steps: [
            {
              id: "order",
              action: "create_order",
              input: { name: { from: "name" }, customer_id: { from: "customer_id" } },
            },
            { action: "submit_order", input: { id: { fromStep: "order", field: "id" } } },
          ],
        },
        {
          name: "existing_order",
          title: "Existing order",
          description: "Submit an existing order",
          inputSchema: { ...inputSchema, required: ["id"], properties: { id: name } },
          steps: [
            { action: "submit_order", input: { id: { from: "id" } } },
            { action: "create_order", input: { name: "Follow up", customer_id: 1 } },
          ],
        },
        {
          name: "change_customer",
          title: "Change customer",
          description: "Relink an existing order",
          inputSchema: { ...inputSchema, required: ["id"], properties: { id: name } },
          steps: [
            { action: "edit_order", input: { id: { from: "id" }, revision: 0, customer_id: 4 } },
            { action: "submit_order", input: { id: { from: "id" } } },
          ],
        },
      ],
    }) as const;
  try {
    await migrateDatabase(first);
    const runtime = async (database: ReturnType<typeof createDatabase>) => {
      const { pack } = await installPackFactory(database, factory, host);
      return createRuntime(pack, {
        scope,
        kind: "session",
        id: "operator",
        principalId: "operator",
        grants: pack.operations.map(({ name }) => name),
      });
    };
    const [a, b] = await Promise.all([runtime(first), runtime(peer)]);
    return {
      first,
      peer,
      a,
      b,
      ids: async () =>
        (
          await createRecordStore(peer).list({
            scope,
            model: JSON.stringify([namespace, "order"]),
            cursor: null,
          })
        ).ids,
      failNextRead() {
        pause = async () => {
          throw new Error("Host unavailable");
        };
      },
      pauseRead(deny = false) {
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        pause = async () => {
          entered.resolve();
          await gate.promise;
          return !deny;
        };
        return { entered: entered.promise, release: () => gate.resolve() };
      },
    };
  } catch (error) {
    await Promise.allSettled([first.close(), peer.close()]);
    throw error;
  }
}

test.skipIf(!url)(
  "linked creation reads the host before the transaction and rolls back with the receipt",
  async () => {
    const { first, peer, a, b, ids, pauseRead } = await fixture();
    const key = { request_key: "open" };
    const advance = { ...key, revision: 0 };
    const transact = first.orm.transaction.bind(first.orm);
    try {
      await a.invoke("start_flow_open_order", { ...key, name: "Arrival", customer_id: 1 });
      const gate = pauseRead();
      const fault = new Error("Interrupted before linked receipt commit");
      let transactional = false;
      first.orm.transaction = (run, options) =>
        transact(async (tx) => {
          transactional = true;
          await run(tx);
          throw fault;
        }, options);
      const pending = a.invoke("advance_flow_open_order", advance);
      try {
        await gate.entered;
        expect(transactional).toBe(false);
        expect(await b.invoke("read_flow_open_order", key)).toMatchObject({
          report: { output: { status: "ready", revision: 0, receipts: [] } },
        });
      } finally {
        gate.release();
        await pending.catch(() => {});
      }
      await expect(pending).rejects.toThrow(fault.message);
      expect(await ids()).toEqual([]);
      expect(await b.invoke("advance_flow_open_order", advance)).toMatchObject({
        report: { output: { revision: 2, receipts: [{ status: "applied" }] } },
      });
      expect(await ids()).toHaveLength(1);
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);

test.skipIf(!url)(
  "linked creation retries a host lookup failure without creating a record",
  async () => {
    const { first, peer, a, b, ids, failNextRead } = await fixture();
    const key = { request_key: "host-unavailable" };
    try {
      await a.invoke("start_flow_open_order", { ...key, name: "Arrival", customer_id: 1 });
      failNextRead();
      expect(await a.invoke("advance_flow_open_order", { ...key, revision: 0 })).toMatchObject({
        report: {
          output: {
            status: "ready",
            revision: 2,
            receipts: [{ status: "not_dispatched", error: "host_unavailable" }],
          },
        },
      });
      expect(await ids()).toEqual([]);
      expect(await b.invoke("advance_flow_open_order", { ...key, revision: 2 })).toMatchObject({
        report: { output: { revision: 4, receipts: [{ status: "applied" }] } },
      });
      expect(await ids()).toHaveLength(1);
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);

test.skipIf(!url)(
  "a concurrent native edit invalidates a prefetched relation without advancing the flow",
  async () => {
    const { first, peer, a, b, pauseRead } = await fixture();
    const key = { request_key: "submit" };
    const advance = { ...key, revision: 0 };
    try {
      const created = await a.invoke("create_order", { name: "Arrival", customer_id: 1 });
      if (!created.ok) throw new Error("Expected an order");
      const id = created.report.record;
      await a.invoke("start_flow_existing_order", { ...key, id });
      const gate = pauseRead();
      const pending = a.invoke("advance_flow_existing_order", advance);
      try {
        await gate.entered;
        expect(await b.invoke("edit_order", { id, revision: 0, customer_id: 2 })).toMatchObject({
          report: { output: { customer_id: 2, revision: 1 } },
        });
      } finally {
        gate.release();
        await pending.catch(() => {});
      }
      expect(await pending).toEqual({ ok: false, error: "record_stale" });
      expect(await b.invoke("read_order", { id })).toMatchObject({
        report: { output: { customer_id: 2, revision: 1, status: "draft" } },
      });
      expect(await b.invoke("read_flow_existing_order", key)).toMatchObject({
        report: { output: { status: "ready", revision: 0, receipts: [] } },
      });
      expect(await b.invoke("advance_flow_existing_order", advance)).toMatchObject({
        report: { output: { revision: 2, receipts: [{ status: "applied" }] } },
      });
      expect(await b.invoke("read_order", { id })).toMatchObject({
        report: { output: { customer_id: 2, revision: 2, status: "submitted" } },
      });
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);

test.skipIf(!url)(
  "a refused relation lookup cannot reject a flow using a stale local record",
  async () => {
    const { first, peer, a, b, pauseRead } = await fixture();
    const key = { request_key: "change" };
    const advance = { ...key, revision: 0 };
    try {
      const created = await a.invoke("create_order", { name: "Arrival", customer_id: 1 });
      if (!created.ok) throw new Error("Expected an order");
      const id = created.report.record;
      await a.invoke("start_flow_change_customer", { ...key, id });
      const gate = pauseRead(true);
      const pending = a.invoke("advance_flow_change_customer", advance);
      try {
        await gate.entered;
        expect(await b.invoke("edit_order", { id, revision: 0, name: "Amended" })).toMatchObject({
          report: { output: { name: "Amended", revision: 1 } },
        });
      } finally {
        gate.release();
        await pending.catch(() => {});
      }
      expect(await pending).toEqual({ ok: false, error: "record_stale" });
      expect(await b.invoke("read_flow_change_customer", key)).toMatchObject({
        report: { output: { status: "ready", revision: 0, receipts: [] } },
      });
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);
