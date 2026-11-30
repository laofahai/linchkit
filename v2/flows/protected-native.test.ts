import { expect, test } from "bun:test";
import type { HostProvider } from "../connectors/installed";
import { type Actor, createRuntime } from "../core";
import type { EntityDefinition } from "../entities";
import { installPackFactory, type PackEnvironment } from "../installed";
import { createHostRecordAction } from "../sdk";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import type { FlowDefinition } from "./definition";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const ticketId = { type: "string", title: "Ticket ID", minLength: 1 } as const;
const hostId = { type: "integer", title: "Host ID", minimum: 1 } as const;
const ownerPolicy = { row: { kind: "owner" } } as const;
const ticket: EntityDefinition = {
  name: "ticket",
  title: "Ticket",
  source: { kind: "native" },
  fields: { label: { type: "string", title: "Label", required: true } },
  workflow: {
    field: "status",
    title: "Status",
    initial: "draft",
    states: ["draft", "prepared"],
    transitions: [
      { name: "prepare_ticket", title: "Prepare ticket", from: "draft", to: "prepared" },
    ],
  },
};
const flow: FlowDefinition = {
  name: "publish",
  title: "Publish",
  description: "Prepare the ticket and file the result with the host.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["ticket", "host_id"],
    properties: { ticket: ticketId, host_id: hostId },
  },
  steps: [
    { id: "prepared", action: "prepare_ticket", input: { id: { from: "ticket" } } },
    { id: "published", action: "publish_ticket", input: { id: { from: "host_id" } } },
    { action: "create_acknowledgment", input: { host_id: { fromStep: "published", field: "id" } } },
  ],
};

function packFactory(policy?: EntityDefinition["policy"], definition = flow) {
  return (environment: PackEnvironment) => ({
    name: "Protected native flow",
    namespace: "protected_native_flow_test",
    version: "1",
    entities: [
      { ...ticket, policy },
      {
        name: "acknowledgment",
        title: "Acknowledgment",
        source: { kind: "native" as const },
        fields: { host_id: { ...hostId, required: true } },
      },
    ],
    flows: [definition],
    operations: [
      createHostRecordAction({
        environment,
        name: "publish_ticket",
        binding: "publish",
        title: "Publish ticket",
        description: "Publish the prepared ticket to the host.",
      }),
    ],
  });
}

function hostProvider(scope: string, calls: [string, number][] = []): HostProvider {
  const published = new Set<number>();
  return {
    scope,
    reader: {
      async describe() {
        return [];
      },
      async read(id) {
        return { published: published.has(id) };
      },
    },
    actions: {
      async publish(actor, id) {
        calls.push([actor.principalId, id]);
        published.add(id);
        return { evidence: "Host publication confirmed" };
      },
    },
  };
}

test("admits compiler-generated native mutations with a row policy", async () => {
  const database = createDatabase("postgres://localhost/unused");
  try {
    const { pack } = await installPackFactory(
      database,
      packFactory(ownerPolicy),
      hostProvider("synthetic"),
    );
    expect(pack.operations.map(({ name }) => name)).toContain("start_flow_publish");
  } finally {
    await database.close();
  }
});

test("rejects output captures, verifiers, and field projections for protected native steps", async () => {
  const database = createDatabase("postgres://localhost/unused");
  const host = hostProvider("synthetic");
  try {
    const captured: FlowDefinition = {
      ...flow,
      steps: [
        { id: "created", action: "create_ticket", input: { label: "Hidden value" } },
        { action: "prepare_ticket", input: { id: { fromStep: "created", field: "id" } } },
      ],
    };
    const verified: FlowDefinition = {
      ...flow,
      steps: [
        {
          action: "prepare_ticket",
          input: { id: { from: "ticket" } },
          verify: {
            action: "read_ticket",
            input: { id: { from: "ticket" } },
            field: "status",
            equals: "prepared",
          },
        },
        { action: "publish_ticket", input: { id: { from: "host_id" } } },
      ],
    };
    await expect(
      installPackFactory(database, packFactory(ownerPolicy, captured), host),
    ).rejects.toThrow(/captur/i);
    await expect(
      installPackFactory(database, packFactory(ownerPolicy, verified), host),
    ).rejects.toThrow(/verif/i);
    await expect(
      installPackFactory(
        database,
        packFactory({ ...ownerPolicy, fields: { label: { read: ["label_read"] } } }),
        host,
      ),
    ).rejects.toThrow(/field/i);
  } finally {
    await database.close();
  }
});

test.skipIf(!url)(
  "protected native steps apply the current row scope before calling the host",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    const calls: [string, number][] = [];
    const host = hostProvider(scope, calls);
    try {
      await migrateDatabase(database);
      const { pack } = await installPackFactory(database, packFactory(ownerPolicy), host);
      const principal = "owner";
      const actor: Actor = {
        scope,
        kind: "session",
        id: principal,
        principalId: principal,
        grants: pack.operations.map(({ name }) => name),
      };
      const owner = createRuntime(pack, actor);
      const created = await owner.invoke("create_ticket", { label: "Private ticket" });
      if (!created.ok) throw new Error(created.error);
      const args = { request_key: "publish", ticket: created.report.record, host_id: 17 };
      const key = { request_key: args.request_key };

      for (const actorWithoutRow of [
        { ...actor, id: "another-owner", principalId: "another-owner" },
        { ...actor, scope: crypto.randomUUID() },
      ]) {
        const denied = createRuntime(pack, actorWithoutRow);
        expect(await denied.invoke("start_flow_publish", args)).toMatchObject({ ok: true });
        expect(await denied.invoke("advance_flow_publish", { ...key, revision: 0 })).toMatchObject({
          ok: true,
          report: {
            output: {
              status: "rejected",
              receipts: [
                { action: "prepare_ticket", status: "rejected", error: "record_unavailable" },
              ],
            },
          },
        });
        expect(await denied.invoke("advance_flow_publish", { ...key, revision: 2 })).toMatchObject({
          report: { output: { status: "rejected" } },
        });
      }
      expect(calls).toEqual([]);
      expect(await host.reader.read(17)).toEqual({ published: false });
      expect(await owner.invoke("read_ticket", { id: args.ticket })).toMatchObject({
        report: { output: { status: "draft" } },
      });

      expect(await owner.invoke("start_flow_publish", args)).toMatchObject({ ok: true });
      expect(await owner.invoke("advance_flow_publish", { ...key, revision: 0 })).toMatchObject({
        report: { output: { nextAction: "publish_ticket", revision: 2 } },
      });
      const dispatch = { ...key, revision: 2 };
      const outcomes = await Promise.all([
        owner.invoke("advance_flow_publish", dispatch),
        owner.invoke("advance_flow_publish", dispatch),
      ]);
      expect(outcomes.every((result) => result.ok)).toBe(true);
      expect(calls).toEqual([["owner", 17]]);
      expect(await host.reader.read(17)).toEqual({ published: true });
      expect(await owner.invoke("advance_flow_publish", { ...key, revision: 4 })).toMatchObject({
        report: { output: { status: "completed", revision: 6 } },
      });
      expect(await owner.invoke("read_ticket", { id: args.ticket })).toMatchObject({
        report: { output: { status: "prepared" } },
      });
      const read = await owner.invoke("read_flow_publish", key);
      expect(read).toMatchObject({
        report: {
          output: {
            status: "completed",
            receipts: [
              { action: "prepare_ticket", status: "applied" },
              { action: "publish_ticket", status: "applied" },
              { action: "create_acknowledgment", status: "applied" },
            ],
          },
        },
      });
      expect(JSON.stringify(read)).not.toContain('"outputs"');
      expect(JSON.stringify(read)).not.toContain(args.ticket);
      expect(JSON.stringify(read)).not.toContain("Private ticket");
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "changing the native row policy invalidates existing unfinished runs",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    const host = hostProvider(scope);
    try {
      await migrateDatabase(database);
      const actor: Actor = {
        scope,
        kind: "session",
        id: "owner",
        principalId: "owner",
        grants: [
          "start_flow_publish",
          "advance_flow_publish",
          "read_flow_publish",
          "prepare_ticket",
          "publish_ticket",
          "create_acknowledgment",
        ],
      };
      const before = (await installPackFactory(database, packFactory(), host)).pack;
      const key = { request_key: "legacy" };
      expect(
        await createRuntime(before, actor).invoke("start_flow_publish", {
          ...key,
          ticket: "historic-ticket",
          host_id: 17,
        }),
      ).toMatchObject({ ok: true });
      const same = (await installPackFactory(database, packFactory(), host)).pack;
      expect(await createRuntime(same, actor).invoke("read_flow_publish", key)).toMatchObject({
        report: { output: { status: "ready" } },
      });
      const updated = (await installPackFactory(database, packFactory(ownerPolicy), host)).pack;
      const current = createRuntime(updated, actor);
      expect(await current.invoke("read_flow_publish", key)).toMatchObject({
        report: { output: { status: "model_changed", revision: 0 } },
      });
      expect(await current.invoke("advance_flow_publish", { ...key, revision: 0 })).toEqual({
        ok: false,
        error: "record_conflict",
      });
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)("a revoked row grant stops the native step before host dispatch", async () => {
  if (!url) throw new Error("Dedicated PostgreSQL required");
  const database = createDatabase(url);
  const scope = crypto.randomUUID();
  const calls: [string, number][] = [];
  try {
    await migrateDatabase(database);
    const { pack } = await installPackFactory(
      database,
      packFactory({
        row: { kind: "field", field: "label", grants: { ticket_region: ["Region"] } },
      }),
      hostProvider(scope, calls),
    );
    const actor: Actor = {
      scope,
      kind: "session",
      id: "operator",
      principalId: "operator",
      grants: pack.operations.map(({ name }) => name),
    };
    const operator = createRuntime(pack, { ...actor, grants: [...actor.grants, "ticket_region"] });
    const created = await operator.invoke("create_ticket", { label: "Region" });
    if (!created.ok) throw new Error(created.error);
    const key = { request_key: "revoked" };
    expect(
      await operator.invoke("start_flow_publish", {
        ...key,
        ticket: created.report.record,
        host_id: 17,
      }),
    ).toMatchObject({ ok: true });
    const revoked = createRuntime(pack, actor);
    expect(await revoked.invoke("advance_flow_publish", { ...key, revision: 0 })).toMatchObject({
      report: { output: { status: "rejected", receipts: [{ error: "record_unavailable" }] } },
    });
    expect(await operator.invoke("read_ticket", { id: created.report.record })).toMatchObject({
      report: { output: { status: "draft" } },
    });
    expect(calls).toEqual([]);
  } finally {
    await database.close();
  }
});
