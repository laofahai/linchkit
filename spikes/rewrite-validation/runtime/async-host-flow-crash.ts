// Set LINCHKIT_V2_TEST_DATABASE_URL and LINCHKIT_V2_HOST_TEST_DATABASE_URL to distinct disposable loopback databases.
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { createHostReceiptLookup } from "../../../v2/connectors/host-attempts";
import { type ActionValue, type Actor, createRuntime, type JsonValue } from "../../../v2/core";
import type { HostActionReceipt } from "../../../v2/host-attempt-receipt";
import { installPackFactory } from "../../../v2/installed";
import {
  type CorrelatedHostStatus,
  createCorrelatedHostRecordAction,
  createHostRecordAction,
  type FlowDefinition,
  type PackEnvironment,
} from "../../../v2/sdk";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";
import { flowRuns, hostActionAttempts, nativeRecords } from "../../../v2/storage/schema";
import {
  actorHeaders,
  asyncTestHost,
  clearHostFixture,
  finishHostRequest,
  fixtureReader,
  hostActivity,
  remoteId as id,
  remoteLabel,
  seedHostRecord,
  setFault,
} from "./async-host-fixture";

const script = fileURLToPath(import.meta.url);
const runtimeEnv = "LINCHKIT_V2_TEST_DATABASE_URL";
const hostEnv = "LINCHKIT_V2_HOST_TEST_DATABASE_URL";
const namespace = "async_fixture";
const correlated = "send_correlated";
const legacy = "send_legacy";
const flowNames = { [correlated]: "correlated", [legacy]: "legacy" } as const;
type HostAction = keyof typeof flowNames;
type Input = Record<string, ActionValue>;
type Behavior = "normal" | "lose_response" | "stop_after_acceptance";
type RuntimeResult = Awaited<ReturnType<ReturnType<typeof createRuntime>["invoke"]>>;

function loopback(key: string, protocol: "postgres:" | "http:") {
  const setting = process.env[key];
  assert(setting, `Set ${key} to a dedicated loopback service`);
  const url = new URL(setting);
  assert(
    url.protocol === protocol && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
    `Set ${key} to a dedicated loopback service`,
  );
  return url;
}

function outputObject(value: JsonValue | undefined) {
  assert(value && typeof value === "object" && !Array.isArray(value));
  return value;
}

function report(result: RuntimeResult) {
  assert(result.ok, JSON.stringify(result));
  return outputObject(result.report.output);
}

const inputSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "integer", title: "Remote ID", minimum: 1 } },
  additionalProperties: false,
} as const;

function fixturePack(environment: PackEnvironment) {
  const options = (name: HostAction) => ({
    name,
    title: name,
    description: "Request dispatch in the independent async host fixture",
    binding: name,
    environment,
  });
  return {
    name: "Asynchronous host fixture",
    namespace,
    version: "1",
    operations: [
      createCorrelatedHostRecordAction(options(correlated)),
      createHostRecordAction(options(legacy)),
    ],
    relations: [
      { from: "ticket", field: "remote_id", to: "remote", labelField: "name", title: "Remote" },
    ],
    entities: [
      {
        name: "remote",
        title: "Remote",
        source: { kind: "host", mapping: { completed: "completed", name: "name" } },
        fields: {
          completed: { type: "boolean", title: "Completed", required: true },
          name: { type: "string", title: "Name", required: true },
        },
      },
      {
        name: "ticket",
        title: "Ticket",
        source: { kind: "native" },
        fields: { remote_id: { type: "integer", title: "Remote ID", required: true } },
      },
    ],
    flows: ([correlated, legacy] as const).map(
      (action): FlowDefinition => ({
        name: flowNames[action],
        title: flowNames[action],
        description: "Deliver asynchronously and record a verified ticket",
        inputSchema,
        steps: [
          {
            id: "send",
            action,
            input: { id: { from: "id" } },
            verify: {
              action: "read_remote",
              input: { id: { from: "id" } },
              field: "completed",
              equals: true,
            },
          },
          { action: "create_ticket", input: { remote_id: { fromStep: "send", field: "id" } } },
        ],
      }),
    ),
  } as const;
}

async function runtimeReplica(action: string, payload: string) {
  const origin = loopback("ASYNC_FIXTURE_ORIGIN", "http:");
  const database = createDatabase(loopback(runtimeEnv, "postgres:").href);
  const scope = process.env.ASYNC_FIXTURE_SCOPE;
  assert(scope);
  const behavior = process.env.ASYNC_FIXTURE_BEHAVIOR as Behavior;
  async function submit(actor: Actor, values: { id: number; dispatchKey: string }) {
    const response = await fetch(new URL("submit", origin), {
      method: "POST",
      headers: { ...actorHeaders(actor), "content-type": "application/json" },
      body: JSON.stringify(values),
    });
    assert.equal(response.status, 202, "The upstream fixture must commit acceptance first");
    if (behavior === "stop_after_acceptance") {
      writeSync(1, "upstream_committed\n");
      process.kill(process.pid, "SIGSTOP");
    }
    if (behavior === "lose_response") {
      await response.body?.cancel();
      throw new Error("Fixture lost the upstream response before parsing the receipt");
    }
    return (await response.json()) as CorrelatedHostStatus;
  }

  try {
    const { pack } = await installPackFactory(database, fixturePack, {
      scope,
      reader: fixtureReader(origin),
      correlatedActions: {
        [correlated]: {
          namespace: "fixture:independent-host:dispatch",
          submit,
          async status(actor, request) {
            const url = new URL("request", origin);
            url.search = new URLSearchParams({
              id: String(request.id),
              dispatchKey: request.dispatchKey,
            }).toString();
            return (await (
              await fetch(url, { headers: actorHeaders(actor) })
            ).json()) as CorrelatedHostStatus;
          },
        },
      },
      actions: {
        [legacy]: async (actor, recordId) => {
          await submit(actor, { id: recordId, dispatchKey: crypto.randomUUID() });
          return { hostError: "host_outcome_unverified" };
        },
      },
    });
    const revoked = process.env.ASYNC_FIXTURE_REVOKE === "1";
    const actor: Actor = {
      scope,
      kind: "session",
      id: "operator",
      principalId: "operator",
      grants: pack.operations
        .map(({ name }) => name)
        .filter((name) => !revoked || name !== correlated),
    };
    const input = JSON.parse(payload);
    const result =
      action === "receipt"
        ? await createHostReceiptLookup(database, pack)(actor, input.action, input.key)
        : await createRuntime(pack, actor).invoke(action, input);
    console.log(JSON.stringify(result));
  } finally {
    await database.close();
  }
}

async function hostReplica() {
  const scope = process.env.ASYNC_FIXTURE_SCOPE;
  assert(scope);
  const database = createDatabase(loopback(hostEnv, "postgres:").href);
  const server = asyncTestHost(database, scope);
  writeSync(1, `${server.url.href}\n`);
}

type Child = Bun.Subprocess<"ignore", "pipe", "pipe">;

function start(args: string[], env: Record<string, string>, timeoutMs = 15_000): Child {
  const child = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timeout.unref();
  void child.exited.finally(() => clearTimeout(timeout));
  return child;
}

async function stop(child: Child) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await child.exited;
}

async function firstLine(child: Child) {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes("\n")) {
      const { done, value } = await reader.read();
      if (done)
        throw new Error(
          `Worker exited before fixture checkpoint: ${await Bun.readableStreamToText(child.stderr)}`,
        );
      output += decoder.decode(value, { stream: true });
    }
    const line = output.split("\n")[0];
    assert(line, "Expected a non-empty fixture checkpoint");
    return line;
  } finally {
    reader.releaseLock();
  }
}

async function verify() {
  const runtimeUrl = loopback(runtimeEnv, "postgres:");
  const hostUrl = loopback(hostEnv, "postgres:");
  assert.notEqual(
    hostUrl.port || "5432",
    runtimeUrl.port || "5432",
    "Use a second PostgreSQL server on a separate port for the simulated host",
  );
  const runtimeDatabase = createDatabase(runtimeUrl.href);
  const hostDatabase = createDatabase(hostUrl.href);
  try {
    await Promise.all([migrateDatabase(runtimeDatabase), migrateDatabase(hostDatabase)]);
    for (const options of [
      { action: correlated, behavior: "normal" },
      { action: correlated, behavior: "lose_response" },
      { action: correlated, behavior: "stop_after_acceptance" },
      { action: legacy, behavior: "stop_after_acceptance" },
    ] as const) {
      const scope = crypto.randomUUID();
      await seedHostRecord(hostDatabase, scope);
      const startHost = () =>
        start(["host"], { [hostEnv]: hostUrl.href, ASYNC_FIXTURE_SCOPE: scope }, 60_000);
      let host = startHost();
      try {
        let origin = await firstLine(host);
        assert(origin);
        const replica = (
          action: string,
          args: Input,
          behavior: Behavior = "normal",
          revoked = false,
        ) =>
          start(["runtime", action, JSON.stringify(args)], {
            [runtimeEnv]: runtimeUrl.href,
            ASYNC_FIXTURE_SCOPE: scope,
            ASYNC_FIXTURE_ORIGIN: origin,
            ASYNC_FIXTURE_BEHAVIOR: behavior,
            ASYNC_FIXTURE_REVOKE: revoked ? "1" : "0",
          });

        const invoke = async (
          action: string,
          args: Input,
          behavior?: Behavior,
          revoked?: boolean,
        ) => {
          const child = replica(action, args, behavior, revoked);
          const [exit, stdout, stderr] = await Promise.all([
            child.exited,
            Bun.readableStreamToText(child.stdout),
            Bun.readableStreamToText(child.stderr),
          ]);
          assert.equal(exit, 0, stderr || `Replica exited with ${child.signalCode ?? exit}`);
          return JSON.parse(stdout);
        };
        const drive = (action: string, args: Input, behavior?: Behavior) =>
          invoke(action, args, behavior).then(report);
        const flow = flowNames[options.action];
        const key = { request_key: crypto.randomUUID() };
        const advance = `advance_flow_${flow}`;
        const read = () => drive(`read_flow_${flow}`, key);
        assert.equal((await drive(`start_flow_${flow}`, { ...key, id })).status, "ready");
        if (options.behavior === "stop_after_acceptance") {
          const owner = replica(advance, { ...key, revision: 0 }, options.behavior);
          try {
            assert.equal(await firstLine(owner), "upstream_committed");
            assert.equal((await hostActivity(hostDatabase, scope)).dispatches.length, 1);
          } finally {
            await stop(owner);
          }
          assert.equal(owner.signalCode, "SIGKILL");
          await stop(host);
          host = startHost();
          origin = await firstLine(host);
          assert(origin);
        } else {
          assert.equal(
            (await drive(advance, { ...key, revision: 0 }, options.behavior)).status,
            "awaiting_verification",
          );
        }

        const before = await hostActivity(hostDatabase, scope);
        assert.equal(before.dispatches.length, 1);
        assert.equal(before.effects.length, 0);
        assert.equal(before.lookups.length, 0);
        const upstream = before.dispatches[0];
        assert(upstream);
        assert.equal(upstream.id, id);

        const inflight = await read();
        assert.equal(inflight.status, "awaiting_verification");
        assert(Array.isArray(inflight.receipts));
        const { hostRequestKey } = outputObject(inflight.receipts[0]);
        assert.equal(typeof hostRequestKey, "string");
        const readReceipt = async () =>
          (await invoke("receipt", {
            action: options.action,
            key: String(hostRequestKey),
          })) as HostActionReceipt | null;
        const localReceipt = await readReceipt();
        assert.equal(
          localReceipt?.status,
          options.behavior === "stop_after_acceptance" ? "pending" : "unverified",
        );
        if (options.behavior === "stop_after_acceptance")
          assert.equal(localReceipt?.finishedAt, null);
        assert.equal((await drive("read_remote", { id })).completed, true);
        assert.equal((await hostActivity(hostDatabase, scope)).lookups.length, 0);

        async function resume() {
          const current = await read();
          assert.equal(typeof current.revision, "number");
          return drive(advance, { ...key, revision: Number(current.revision) });
        }
        assert.equal((await resume()).status, "awaiting_verification");
        await finishHostRequest(hostDatabase, scope, upstream);

        if (options.action === correlated) {
          const current = await read();
          const lookupCount = (await hostActivity(hostDatabase, scope)).lookups.length;
          assert.equal(lookupCount, 1);
          assert.deepEqual(
            await invoke(advance, { ...key, revision: Number(current.revision) }, undefined, true),
            {
              ok: false,
              error: "host_access_denied",
            },
          );
          assert.equal((await hostActivity(hostDatabase, scope)).lookups.length, lookupCount);
          for (const fault of ["wrong_record", "wrong_key", "denied"] as const) {
            await setFault(hostDatabase, scope, fault);
            assert.equal(
              (await resume()).status,
              "awaiting_verification",
              `Flow advanced with ${fault}`,
            );
          }
          await setFault(hostDatabase, scope, "confirm_together");
          const pending = await read();
          assert.equal(typeof pending.revision, "number");
          const recovery = { ...key, revision: Number(pending.revision) };
          const [first, second] = await Promise.all([
            drive(advance, recovery),
            drive(advance, recovery),
          ]);
          assert.equal(first.status, "ready");
          assert.equal(first.revision, recovery.revision + 1);
          assert.deepEqual(first, second, "Both replicas must return the same committed receipt");
          assert.deepEqual(await read(), first);
          assert(Array.isArray(first.receipts));
          assert.equal(first.receipts.length, 1);
          assert.equal(outputObject(first.receipts[0]).status, "applied");
          assert.equal(
            (await resume()).status,
            "completed",
            "The exact host result must bind the next native step",
          );
          assert.equal((await resume()).status, "completed");
        } else {
          assert.equal((await resume()).status, "awaiting_verification");
        }

        assert.equal(
          (await readReceipt())?.status,
          options.action === correlated ? "verified" : "pending",
        );
        const after = await hostActivity(hostDatabase, scope);
        assert.deepEqual(after.dispatches, [upstream]);
        assert.deepEqual(after.effects, [upstream]);
        // Pending, three denied or mismatched replies, and both concurrent confirmations.
        assert.equal(after.lookups.length, options.action === correlated ? 6 : 0);
        for (const lookup of after.lookups) assert.deepEqual(lookup, upstream);
        const [run] = await runtimeDatabase.orm
          .select()
          .from(flowRuns)
          .where(eq(flowRuns.scope, scope));
        assert(run);
        assert.match(run.signature, /^native-relations-v1:/);
        const completed = options.action === correlated;
        assert.deepEqual(
          run.state.receipts.slice(1).map(({ action, status }) => ({ action, status })),
          completed ? [{ action: "create_ticket", status: "applied" }] : [],
        );
        const tickets = await runtimeDatabase.orm
          .select({ id: nativeRecords.id, values: nativeRecords.values })
          .from(nativeRecords)
          .where(
            and(
              eq(nativeRecords.scope, scope),
              eq(nativeRecords.model, JSON.stringify([namespace, "ticket"])),
            ),
          );
        assert.equal(tickets.length, completed ? 1 : 0);
        const ticket = tickets[0];
        if (ticket) {
          assert.deepEqual(ticket.values, { remote_id: id });
          assert.deepEqual(await drive("read_ticket", { id: ticket.id }), {
            id: ticket.id,
            remote_id: id,
            remote_id_label: remoteLabel,
          });
        }
        console.log(
          JSON.stringify({
            host: options.action,
            submission: options.behavior,
            afterRecovery: (await read()).status,
            dispatches: after.dispatches.length,
            hostEffects: after.effects.length,
            correlatedLookups: after.lookups.length,
            nativeTickets: tickets.length,
          }),
        );
      } finally {
        await stop(host);
        await Promise.all([
          clearHostFixture(hostDatabase, scope),
          runtimeDatabase.orm.delete(flowRuns).where(eq(flowRuns.scope, scope)),
          runtimeDatabase.orm.delete(hostActionAttempts).where(eq(hostActionAttempts.scope, scope)),
          runtimeDatabase.orm.delete(nativeRecords).where(eq(nativeRecords.scope, scope)),
        ]);
      }
    }
  } finally {
    await Promise.all([runtimeDatabase.close(), hostDatabase.close()]);
  }
}

const [mode, action, payload] = process.argv.slice(2);
if (mode === "runtime") {
  assert(action && payload);
  await runtimeReplica(action, payload);
} else if (mode === "host") {
  await hostReplica();
} else {
  await verify();
}
