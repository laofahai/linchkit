import { expect, test } from "bun:test";
import { type Actor, createRuntime, type Operation } from "../core";
import { installPackFactory, type PackDefinition } from "../installed";
import { recordPackContract } from "../pack-contract";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import type { FlowDefinition } from "./definition";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const name = { type: "string", title: "Name", minLength: 1 } as const;
const inputSchema = {
  type: "object",
  properties: { name },
  required: ["name"],
  additionalProperties: false,
} as const;
const nativeFlow: FlowDefinition = {
  name: "receive",
  title: "Receive",
  description: "Create two records in separate steps.",
  contractVersion: "receiving-v1",
  inputSchema,
  steps: [
    { action: "create_item", input: { name: { from: "name" } } },
    { action: "create_item", input: { name: "Done" } },
  ],
};
const customFlow: FlowDefinition = {
  ...nativeFlow,
  name: "custom",
  steps: [
    { action: "prepare_item", input: { name: { from: "name" } } },
    { action: "finish_item", input: { name: { from: "name" } } },
  ],
};

async function fixture() {
  if (!url) throw new Error("Dedicated PostgreSQL required");
  const first = createDatabase(url);
  const peer = createDatabase(url);
  const calls: string[] = [];
  const namespace = `flow_continuation_${crypto.randomUUID()}`;
  const actor: Actor = {
    scope: crypto.randomUUID(),
    kind: "session",
    id: "operator",
    principalId: "operator",
    grants: [
      "create_item",
      "read_item",
      "prepare_item",
      "finish_item",
      ...["receive", "custom"].flatMap((flow) =>
        ["start", "advance", "read"].map((role) => `${role}_flow_${flow}`),
      ),
    ],
  };
  const operation = (action: string): Operation => ({
    name: action,
    title: action,
    description: action,
    inputSchema,
    async execute(_actor, input) {
      calls.push(action);
      return { record: String(input.name), summary: "Done", findings: [] };
    },
  });
  const initial: PackDefinition = {
    name: "Flow continuation",
    namespace,
    version: "1",
    entities: [
      {
        name: "item",
        title: "Item",
        source: { kind: "native" },
        fields: { name: { ...name, required: true } },
      },
    ],
    operations: [operation("prepare_item"), operation("finish_item")],
    flows: [nativeFlow, customFlow],
  };
  async function install(database: typeof first, definition: PackDefinition) {
    const { pack } = await installPackFactory(database, () => definition);
    return { pack, runtime: createRuntime(pack, actor) };
  }
  try {
    await migrateDatabase(first);
    const old = await install(first, initial);
    await recordPackContract(first, initial);
    return {
      first,
      peer,
      actor,
      initial,
      old,
      calls,
      install,
      async records() {
        return createRecordStore(peer).list({
          scope: actor.scope,
          model: JSON.stringify([namespace, "item"]),
          cursor: null,
        });
      },
      async close() {
        await Promise.allSettled([first.close(), peer.close()]);
      },
    };
  } catch (error) {
    await Promise.allSettled([first.close(), peer.close()]);
    throw error;
  }
}

test.skipIf(!url)(
  "a compatible admitted pack resumes a native run without replaying its committed step",
  async () => {
    const context = await fixture();
    const { initial, old, peer, install, records } = context;
    const key = { request_key: "native" };
    try {
      expect(
        await old.runtime.invoke("start_flow_receive", { ...key, name: "Arrival" }),
      ).toMatchObject({
        ok: true,
      });
      expect(
        await old.runtime.invoke("advance_flow_receive", { ...key, revision: 0 }),
      ).toMatchObject({
        report: { output: { revision: 2, index: 1, receipts: [{ status: "applied" }] } },
      });
      const firstRecord = (await records()).ids;
      expect(firstRecord).toHaveLength(1);
      const next = { ...initial, version: "2" };
      const current = await install(peer, next);
      await recordPackContract(peer, next);
      expect(
        await current.runtime.invoke("start_flow_receive", { ...key, name: "Arrival" }),
      ).toMatchObject({
        report: { output: { revision: 2, modelChanged: false } },
      });
      const advance = { ...key, revision: 2 };
      const outcomes = await Promise.all([
        current.runtime.invoke("advance_flow_receive", advance),
        current.runtime.invoke("advance_flow_receive", advance),
      ]);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ report: { output: { status: "completed", revision: 4 } } });
      }
      expect(await current.runtime.invoke("advance_flow_receive", advance)).toMatchObject({
        report: { output: { status: "completed", revision: 4 } },
      });
      const saved = (await records()).ids;
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining(firstRecord));
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)(
  "custom flow continuation uses current grants and preserves input idempotency across releases",
  async () => {
    const context = await fixture();
    const { old, initial, peer, install, actor, calls } = context;
    const key = { request_key: "custom" };
    try {
      await old.runtime.invoke("start_flow_custom", { ...key, name: "Arrival" });
      await old.runtime.invoke("advance_flow_custom", { ...key, revision: 0 });
      expect(calls).toEqual(["prepare_item"]);
      const current = await install(peer, { ...initial, version: "2" });
      const revoked = createRuntime(current.pack, {
        ...actor,
        grants: actor.grants.filter((grant) => grant !== "finish_item"),
      });
      expect(await revoked.invoke("advance_flow_custom", { ...key, revision: 2 })).toEqual({
        ok: false,
        error: "host_access_denied",
      });
      expect(await current.runtime.invoke("read_flow_custom", key)).toMatchObject({
        report: { output: { status: "ready", revision: 2, modelChanged: false } },
      });
      expect(
        await current.runtime.invoke("start_flow_custom", { ...key, name: "Changed" }),
      ).toEqual({
        ok: false,
        error: "record_conflict",
      });
      expect(
        await current.runtime.invoke("advance_flow_custom", { ...key, revision: 2 }),
      ).toMatchObject({
        report: { output: { status: "completed", revision: 4 } },
      });
      await current.runtime.invoke("advance_flow_custom", { ...key, revision: 2 });
      expect(calls).toEqual(["prepare_item", "finish_item"]);
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)(
  "incompatible action or flow definitions cannot advance a compatible-version receipt",
  async () => {
    const context = await fixture();
    const { old, initial, peer, install, calls } = context;
    const key = { request_key: "incompatible" };
    try {
      await old.runtime.invoke("start_flow_custom", { ...key, name: "Arrival" });
      await old.runtime.invoke("advance_flow_custom", { ...key, revision: 0 });
      const finish = initial.operations?.[1];
      const prepare = initial.operations?.[0];
      if (!finish || !prepare) throw new Error("Both operations required");
      const changes: PackDefinition[] = [
        { ...initial, flows: [nativeFlow, { ...customFlow, contractVersion: "receiving-v2" }] },
        { ...initial, operations: [prepare, { ...finish, requiresHuman: true }] },
        {
          ...initial,
          operations: [
            prepare,
            {
              ...finish,
              inputSchema: { ...inputSchema, properties: { name: { ...name, minLength: 2 } } },
            },
          ],
        },
      ];
      for (const change of changes) {
        const { runtime } = await install(peer, { ...change, version: "2" });
        expect(await runtime.invoke("read_flow_custom", key)).toMatchObject({
          report: { output: { status: "model_changed", revision: 2 } },
        });
        expect(await runtime.invoke("advance_flow_custom", { ...key, revision: 2 })).toEqual({
          ok: false,
          error: "record_conflict",
        });
      }
      expect(calls).toEqual(["prepare_item"]);
      expect(await old.runtime.invoke("read_flow_custom", key)).toMatchObject({
        report: { output: { status: "ready", revision: 2, receipts: [{ status: "applied" }] } },
      });
    } finally {
      await context.close();
    }
  },
);

test.skipIf(!url)(
  "a changed row policy blocks continuation of a persisted native run",
  async () => {
    const context = await fixture();
    const { old, initial, peer, install, records } = context;
    const key = { request_key: "row-policy" };
    try {
      await old.runtime.invoke("start_flow_receive", { ...key, name: "Arrival" });
      await old.runtime.invoke("advance_flow_receive", { ...key, revision: 0 });
      const candidate = {
        ...initial,
        version: "2",
        entities: initial.entities?.map((entity) => ({
          ...entity,
          policy: { row: { kind: "owner" as const } },
        })),
      };
      const { runtime } = await install(peer, candidate);
      expect(await runtime.invoke("read_flow_receive", key)).toMatchObject({
        report: { output: { status: "model_changed", revision: 2 } },
      });
      expect(await runtime.invoke("advance_flow_receive", { ...key, revision: 2 })).toEqual({
        ok: false,
        error: "record_conflict",
      });
      expect((await records()).ids).toHaveLength(1);
    } finally {
      await context.close();
    }
  },
);
