// One independent runtime process for the PostgreSQL crash-recovery probe.
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { createHostAttemptLookup } from "../../../v2/connectors/host-attempts";
import { type Actor, createRuntime } from "../../../v2/core";
import { installPackFactory } from "../../../v2/installed";
import { createHostRecordAction, type PackEnvironment } from "../../../v2/sdk";
import { createDatabase } from "../../../v2/storage/database";
import { hostActionAttempts } from "../../../v2/storage/schema";

const [operation, payload] = process.argv.slice(2);
const {
  LINCHKIT_V2_TEST_DATABASE_URL: url,
  REPLICA_SCOPE: scope,
  REPLICA_HOST: origin,
} = process.env;
assert(url && scope && origin && operation && payload);
assert(
  [url, origin].every((value) =>
    ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname),
  ),
  "Use only the isolated loopback replica fixture",
);
const database = createDatabase(url);
if (process.env.REPLICA_PAUSE_BEFORE_CLAIM === "1") {
  const insert = database.orm.insert.bind(database.orm);
  database.orm.insert = (table) => {
    if (Object.is(table, hostActionAttempts)) {
      writeSync(1, "before_host_claim\n");
      process.kill(process.pid, "SIGSTOP");
    }
    return insert(table);
  };
}
const kind = process.env.REPLICA_ACTOR === "agent" ? "agent" : "session";
const actor: Actor = {
  scope,
  id: kind === "agent" ? "delegate" : "reviewer",
  principalId: "reviewer",
  kind,
  grants: [
    "create_ticket",
    "read_ticket",
    "prepare_ticket",
    "send_remote",
    "read_remote",
    "start_flow_delivery",
    "read_flow_delivery",
    "advance_flow_delivery",
    "takeover_flow_delivery",
  ],
};
const factory = (environment: PackEnvironment) =>
  ({
    name: "Replica fixture",
    version: "1",
    namespace: "replica_fixture",
    entities: [
      {
        name: "ticket",
        title: "Ticket",
        source: { kind: "native" },
        fields: { label: { type: "string", title: "Label", required: true } },
        workflow: {
          field: "state",
          title: "State",
          initial: "draft",
          edit: { name: "edit_ticket", title: "Edit ticket", states: ["draft"] },
          states: ["draft", "prepared"],
          transitions: [
            { name: "prepare_ticket", title: "Prepare", from: "draft", to: "prepared" },
          ],
        },
      },
      {
        name: "remote",
        title: "Remote",
        source: { kind: "host", mapping: { sent: "sent" } },
        fields: { sent: { type: "boolean", title: "Sent", required: true } },
      },
    ],
    operations: [
      createHostRecordAction({
        name: "send_remote",
        title: "Send",
        description: "Send locally",
        binding: "send_remote",
        environment,
      }),
    ],
    flows: [
      {
        name: "delivery",
        title: "Delivery",
        description: "Prepare and send",
        inputSchema: {
          type: "object",
          required: ["ticket", "remote"],
          properties: {
            ticket: { type: "string", title: "Ticket" },
            remote: { type: "integer", title: "Remote", minimum: 1 },
          },
          additionalProperties: false,
        },
        steps: [
          { action: "prepare_ticket", input: { id: { from: "ticket" } } },
          {
            action: "send_remote",
            input: { id: { from: "remote" } },
            verify: {
              action: "read_remote",
              input: { id: { from: "remote" } },
              field: "sent",
              equals: true,
            },
          },
        ],
      },
    ],
  }) as const;
try {
  const { pack } = await installPackFactory(database, factory, {
    scope,
    reader: {
      describe: async () => [{ name: "sent", label: "Sent", type: "boolean", required: true }],
      read: async (id) => (await fetch(new URL(String(id), origin))).json(),
    },
    actions: {
      send_remote: async (_actor, id) => {
        const response = await fetch(new URL(String(id), origin), { method: "POST" });
        assert(response.ok);
        return { evidence: "Loopback host confirmed storage" };
      },
    },
  });
  const input = JSON.parse(payload);
  if (operation === "receipt") {
    const attempt = await createHostAttemptLookup(database, pack)(actor, "send_remote", input.key);
    console.log(JSON.stringify(attempt?.receipt ?? null));
  } else {
    const result = await createRuntime(pack, actor).invoke(operation, input);
    if (process.env.REPLICA_RAW_RESULT === "1") {
      console.log(JSON.stringify(result));
    } else {
      assert(result.ok, JSON.stringify(result));
      console.log(JSON.stringify(result.report));
    }
  }
} finally {
  await database.close();
}
