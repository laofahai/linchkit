import { expect, test } from "bun:test";
import { type Actor, createRuntime, type Operation, registerEntityReader } from "../core";
import type { EntityDefinition } from "../entities";
import { installPackFactory } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import type { FlowDefinition } from "./definition";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const controls = ["start_flow_publish", "advance_flow_publish", "read_flow_publish"];
const recordField = { type: "string", title: "Record", minLength: 1 } as const;
const entity: EntityDefinition = {
  name: "notice",
  title: "Notice",
  source: { kind: "native" },
  fields: { label: { ...recordField, required: true } },
  workflow: {
    field: "status",
    title: "Status",
    initial: "draft",
    states: ["draft", "cancelled"],
    edit: { name: "edit_notice", title: "Edit", states: ["draft"] },
    transitions: [
      {
        name: "cancel_notice",
        title: "Cancel",
        from: "draft",
        to: "cancelled",
        requiresHuman: true,
      },
    ],
  },
};
const flow: FlowDefinition = {
  name: "publish",
  title: "Publish",
  description: "Create a draft and send the generated ID to the host.",
  inputSchema: {
    type: "object",
    required: ["label"],
    properties: { label: recordField },
    additionalProperties: false,
  },
  steps: [
    {
      id: "draft",
      action: "create_notice",
      input: { label: { from: "label" } },
      compensate: {
        action: "cancel_notice",
        input: {
          id: { fromStep: "draft", field: "id" },
          revision: { fromStep: "draft", field: "revision" },
        },
      },
    },
    { action: "publish_notice", input: { id: { fromStep: "draft", field: "id" } } },
  ],
};

test.skipIf(!url)(
  "persisted action outputs bind later steps and stale compensation preserves edits",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const first = createDatabase(url);
    const next = createDatabase(url);
    const published: string[] = [];
    const effect: Operation = {
      name: "publish_notice",
      title: "Publish",
      description: "Receive the ID of the new native record.",
      inputSchema: {
        type: "object",
        properties: { id: recordField },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(_actor, args) {
        published.push(String(args.id));
        return { hostError: "host_rejected" };
      },
    };
    const factory = () => ({
      name: "Published Notices",
      namespace: "published_notices",
      version: "1",
      entities: [entity],
      operations: [effect],
      flows: [flow],
    });
    try {
      await migrateDatabase(first);
      const initial = (await installPackFactory(first, factory)).pack;
      const actor: Actor = {
        scope: crypto.randomUUID(),
        kind: "session",
        principalId: "human",
        id: "human",
        grants: initial.operations.map((op) => op.name),
      };
      const a = createRuntime(initial, actor);
      expect(
        await a.invoke("start_flow_publish", { request_key: "first", label: "Sensitive label" }),
      ).toMatchObject({ ok: true });
      const prepared = await a.invoke("advance_flow_publish", {
        request_key: "first",
        revision: 0,
      });
      expect(prepared).toMatchObject({
        ok: true,
        report: { output: { nextAction: "publish_notice" } },
      });
      expect(JSON.stringify(prepared)).not.toContain("Sensitive label");
      await first.close();

      const installed = (await installPackFactory(next, factory)).pack;
      const b = createRuntime(installed, actor);
      const withoutSource = createRuntime(installed, {
        ...actor,
        grants: actor.grants.filter((grant) => grant !== "create_notice"),
      });
      expect(
        await withoutSource.invoke("advance_flow_publish", { request_key: "first", revision: 2 }),
      ).toMatchObject({
        ok: false,
        error: "host_access_denied",
      });
      expect(published).toHaveLength(0);
      async function advance(key: string, revision: number) {
        const result = await b.invoke("advance_flow_publish", { request_key: key, revision });
        return result.ok ? result.report.output : result;
      }
      expect(await advance("first", 2)).toMatchObject({ status: "compensating" });
      const identifier = published[0];
      expect(identifier).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(prepared)).not.toContain(String(identifier));
      expect(await b.invoke("read_notice", { id: identifier })).toMatchObject({
        report: { output: { label: "Sensitive label", revision: 0 } },
      });
      expect(await advance("first", 4)).toMatchObject({ status: "compensated" });
      expect(await b.invoke("read_notice", { id: identifier })).toMatchObject({
        report: { output: { status: "cancelled", revision: 1 } },
      });

      expect(
        await b.invoke("start_flow_publish", { request_key: "stale", label: "Original" }),
      ).toMatchObject({ ok: true });
      await advance("stale", 0);
      expect(await advance("stale", 2)).toMatchObject({ status: "compensating" });
      const editedId = published[1];
      expect(
        await b.invoke("edit_notice", {
          id: editedId,
          revision: 0,
          label: "Edited after creation",
        }),
      ).toMatchObject({ ok: true });
      expect(await advance("stale", 4)).toMatchObject({
        status: "needs_attention",
        receipts: expect.arrayContaining([
          expect.objectContaining({ action: "cancel_notice", error: "record_stale" }),
        ]),
      });
      expect(await b.invoke("read_notice", { id: editedId })).toMatchObject({
        report: { output: { status: "draft", label: "Edited after creation", revision: 1 } },
      });
      expect(controls.every((name) => b.catalog.some((op) => op.name === name))).toBe(true);
    } finally {
      await Promise.allSettled([first.close(), next.close()]);
    }
  },
);

test.skipIf(!url)(
  "state-only recovery cannot manufacture the prior output required by a later action",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const empty = {
      type: "object",
      required: [],
      properties: {},
      additionalProperties: false,
    } as const;
    const uncertain: Operation = {
      name: "queue_notice",
      title: "Queue",
      description: "This fixture simulates an uncertain write.",
      inputSchema: empty,
      outputSchema: {
        ...empty,
        properties: { id: recordField },
        required: ["id"],
      },
      async execute() {
        return { hostError: "host_outcome_unverified" };
      },
    };
    const verify: Operation = {
      name: "inspect_notice",
      title: "Inspect",
      description: "A matching record can exist without evidence of the original write.",
      inputSchema: empty,
      outputSchema: {
        ...empty,
        properties: { exists: { type: "boolean", title: "Exists" } },
        required: ["exists"],
      },
      async execute() {
        return { record: "look-alike", summary: "Exists", findings: [], output: { exists: true } };
      },
    };
    registerEntityReader(verify);
    let dispatched = 0;
    const notify: Operation = {
      name: "notify_subscribers",
      title: "Notify",
      description: "Use the ID returned by the original write.",
      inputSchema: { ...empty, properties: { id: recordField }, required: ["id"] },
      async execute() {
        dispatched++;
        return { record: "unused", summary: "Sent", findings: [] };
      },
    };
    const definition: FlowDefinition = {
      name: "queue",
      title: "Queue and notify",
      description: "Follow the queue response.",
      inputSchema: empty,
      steps: [
        {
          id: "queued",
          action: uncertain.name,
          input: {},
          verify: { action: verify.name, input: {}, field: "exists", equals: true },
        },
        { action: notify.name, input: { id: { fromStep: "queued", field: "id" } } },
      ],
    };
    const factory = (flowDefinition: FlowDefinition) => () => ({
      name: "Queue",
      version: "1",
      operations: [uncertain, verify, notify],
      flows: [flowDefinition],
    });
    try {
      await migrateDatabase(database);
      await expect(
        installPackFactory(
          database,
          factory({
            ...definition,
            steps: [
              { action: notify.name, input: { id: { fromStep: "queued", field: "id" } } },
              { id: "queued", action: uncertain.name, input: {} },
            ],
          }),
        ),
      ).rejects.toThrow("Invalid prior output");
      const { pack } = await installPackFactory(database, factory(definition));
      const runtime = createRuntime(pack, {
        scope: crypto.randomUUID(),
        id: "human",
        principalId: "human",
        kind: "session",
        grants: pack.operations.map((op) => op.name),
      });
      const args = { request_key: "unknown" };
      expect(await runtime.invoke("start_flow_queue", args)).toMatchObject({ ok: true });
      expect(await runtime.invoke("advance_flow_queue", { ...args, revision: 0 })).toMatchObject({
        report: { output: { status: "awaiting_verification" } },
      });
      expect(await runtime.invoke("advance_flow_queue", { ...args, revision: 2 })).toMatchObject({
        report: {
          output: {
            status: "needs_attention",
            receipts: expect.arrayContaining([
              expect.objectContaining({ error: "output_evidence_missing" }),
            ]),
          },
        },
      });
      expect(dispatched).toBe(0);
    } finally {
      await database.close();
    }
  },
);
