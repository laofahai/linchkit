import { expect, test } from "bun:test";
import { createRuntime, type Operation, registerEntityReader } from "../core";
import type { EntityDefinition } from "../entities";
import { createNativeEventTick } from "../events/delivery";
import type { NativeRecordEvent } from "../events/types";
import { installPackFactory } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import type { FlowDefinition } from "./definition";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const field = { type: "string", title: "Name", minLength: 1 } as const;
const inputSchema = {
  type: "object",
  required: ["name"],
  properties: { name: field },
  additionalProperties: false,
} as const;
const entity: EntityDefinition = {
  name: "item",
  title: "Item",
  source: { kind: "native" },
  fields: { name: { ...field, required: true } },
};
const definition: FlowDefinition = {
  name: "receive",
  title: "Receive",
  description: "Create two records in separate steps.",
  inputSchema,
  steps: [
    { action: "create_item", input: { name: { from: "name" } } },
    { action: "create_item", input: { name: "Done" } },
  ],
};
const namespace = "native_atomic_test";

function factory(flow: FlowDefinition, operations: Operation[] = []) {
  return () => ({
    name: "Native atomicity",
    namespace,
    version: "1",
    entities: [entity],
    flows: [flow],
    operations,
  });
}

function runtimes(packs: Awaited<ReturnType<typeof installPackFactory>>["pack"][]) {
  const scope = crypto.randomUUID();
  return {
    scope,
    clients: packs.map((pack) =>
      createRuntime(pack, {
        scope,
        kind: "session",
        id: "operator",
        principalId: "operator",
        grants: pack.operations.map((op) => op.name),
      }),
    ),
  };
}

const key = { request_key: "receive" };
const advance = { ...key, revision: 0 };
const model = JSON.stringify([namespace, entity.name]);

test.skipIf(!url)(
  "native row and flow receipt roll back together, and only one replica retries",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const first = createDatabase(url);
    const peer = createDatabase(url);
    const fault = new Error("Interrupted before commit");
    const delivered: NativeRecordEvent[] = [];
    const subscribers = [
      {
        id: `receipt_${crypto.randomUUID().slice(0, 8)}`,
        entity: entity.name,
        version: "1",
        async handle(event: NativeRecordEvent) {
          delivered.push(event);
        },
      },
    ];
    const tick = createNativeEventTick(peer, { namespace, subscribers });
    try {
      await migrateDatabase(first);
      const transact = first.orm.transaction.bind(first.orm);
      first.orm.transaction = (run, options) =>
        transact(async (tx) => {
          await run(tx);
          throw fault;
        }, options);
      const packs = await Promise.all(
        [first, peer].map((db) =>
          installPackFactory(db, () => ({ ...factory(definition)(), subscribers })),
        ),
      );
      const {
        scope,
        clients: [a, b],
      } = runtimes(packs.map(({ pack }) => pack));
      if (!a || !b) throw new Error("Two replicas required");
      const records = createRecordStore(peer);
      expect(await a.invoke("start_flow_receive", { ...key, name: "Arrival" })).toMatchObject({
        ok: true,
      });
      await expect(a.invoke("advance_flow_receive", advance)).rejects.toThrow(fault.message);
      expect(await records.list({ scope, model, cursor: null })).toEqual({
        ids: [],
        nextCursor: null,
      });
      expect(await tick()).toBe(false);
      expect(await b.invoke("read_flow_receive", key)).toMatchObject({
        report: { output: { status: "ready", revision: 0, receipts: [] } },
      });

      first.orm.transaction = transact;
      const results = await Promise.all(
        [a, b].map((client) => client.invoke("advance_flow_receive", advance)),
      );
      for (const result of results) {
        expect(result).toMatchObject({
          report: {
            output: { status: "ready", revision: 2, index: 1, receipts: [{ status: "applied" }] },
          },
        });
      }
      const { ids } = await records.list({ scope, model, cursor: null });
      expect(ids).toHaveLength(1);
      const [recordId] = ids;
      if (!recordId) throw new Error("Expected a committed native record");
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(false);
      expect(delivered).toEqual([
        {
          eventId: expect.any(String),
          deliveryId: expect.any(String),
          scope,
          namespace,
          entity: entity.name,
          recordId,
          kind: "created",
        },
      ]);
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);

test.skipIf(!url)(
  "an external verifier runs after the native receipt commits and can retry without repeating the write",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const first = createDatabase(url);
    const peer = createDatabase(url);
    const records = createRecordStore(peer);
    const verifiedAt = Promise.withResolvers<number>();
    const gate = Promise.withResolvers<void>();
    let observed = false;
    const verify: Operation = {
      name: "inspect_receiving",
      title: "Inspect receiving",
      description: "Verify by observing a committed record from another connection.",
      inputSchema: { ...inputSchema, required: [], properties: {} },
      outputSchema: {
        ...inputSchema,
        required: ["found"],
        properties: { found: { type: "boolean", title: "Found" } },
      },
      async execute(actor) {
        verifiedAt.resolve(
          (await records.list({ scope: actor.scope, model, cursor: null })).ids.length,
        );
        await gate.promise;
        return { record: "receipt", summary: "Checked", findings: [], output: { found: observed } };
      },
    };
    registerEntityReader(verify);
    const withVerify = {
      ...definition,
      steps: definition.steps.map((step, index) =>
        index === 0
          ? {
              ...step,
              verify: { action: verify.name, input: {}, field: "found", equals: true },
            }
          : step,
      ),
    };
    try {
      await migrateDatabase(first);
      const packs = await Promise.all(
        [first, peer].map((db) => installPackFactory(db, factory(withVerify, [verify]))),
      );
      const {
        scope,
        clients: [a, b],
      } = runtimes(packs.map(({ pack }) => pack));
      if (!a || !b) throw new Error("Two replicas required");
      await a.invoke("start_flow_receive", { ...key, name: "Arrival" });
      const pending = a.invoke("advance_flow_receive", advance);
      try {
        expect(await verifiedAt.promise).toBe(1);
        expect(await b.invoke("read_flow_receive", key)).toMatchObject({
          report: {
            output: {
              revision: 2,
              status: "awaiting_verification",
              canVerify: true,
              receipts: [{ status: "unknown" }],
            },
          },
        });
      } finally {
        gate.resolve();
        await pending;
      }
      observed = true;
      expect(await b.invoke("advance_flow_receive", { ...advance, revision: 2 })).toMatchObject({
        report: {
          output: { revision: 3, index: 1, status: "ready", receipts: [{ status: "applied" }] },
        },
      });
      expect((await records.list({ scope, model, cursor: null })).ids).toHaveLength(1);
    } finally {
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);
