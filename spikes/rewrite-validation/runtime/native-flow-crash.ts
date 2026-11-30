// LINCHKIT_V2_TEST_DATABASE_URL=<dedicated local PostgreSQL> bun spikes/rewrite-validation/runtime/native-flow-crash.ts
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { type ActionValue, createRuntime, type JsonValue } from "../../../v2/core";
import { installPackFactory, type PackDefinition } from "../../../v2/installed";
import { createDatabase, type Database } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";
import { flowRuns, nativeRecords } from "../../../v2/storage/schema";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
assert(
  url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
  "Set LINCHKIT_V2_TEST_DATABASE_URL to a dedicated loopback PostgreSQL database",
);
const namespace = "native_crash_fixture";
const flow = "prepare";
const transition = "prepare_ticket";
const advance = `advance_flow_${flow}`;
const database = createDatabase(url);
const fixture = () =>
  ({
    name: "Native crash fixture",
    namespace,
    version: "1",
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
          states: ["draft", "prepared", "completed"],
          edit: { name: "edit_ticket", title: "Edit ticket", states: ["draft"] },
          transitions: [
            { name: transition, title: "Prepare", from: "draft", to: "prepared" },
            { name: "complete_ticket", title: "Complete", from: "prepared", to: "completed" },
          ],
        },
      },
    ],
    flows: [
      {
        name: flow,
        title: "Prepare",
        description: "Prepare a native ticket",
        inputSchema: {
          type: "object",
          properties: { ticket: { type: "string", title: "Ticket" } },
          required: ["ticket"],
          additionalProperties: false,
        },
        steps: [
          { action: transition, input: { id: { from: "ticket" } } },
          { action: "complete_ticket", input: { id: { from: "ticket" } } },
        ],
      },
    ],
  }) satisfies PackDefinition;

type TransactionCrash = "before_commit" | "after_commit";
type CrashPoint = TransactionCrash | "legacy_dispatch";
type Args = Record<string, ActionValue>;
type Case = { scope: string; key: string; ticket: string };

async function invoker(scope: string, legacy?: { afterMutation?: () => void }) {
  const { pack: installed, definition } = await installPackFactory(database, fixture);
  let pack = installed;
  if (legacy) {
    const operations = installed.operations.filter((operation) => !operation.flowView);
    // Copy the generated writes as custom operations. Their contracts stay identical,
    // while the runtime no longer recognizes them as eligible for atomic dispatch.
    const legacyOperations = operations.map((operation) => {
      if (operation.name === "complete_ticket") return { ...operation };
      if (operation.name !== transition || !("execute" in operation)) return operation;
      return {
        ...operation,
        async execute(...args: Parameters<typeof operation.execute>) {
          const result = await operation.execute(...args);
          legacy.afterMutation?.();
          return result;
        },
      };
    });
    ({ pack } = await installPackFactory(database, () => ({
      ...definition,
      entities: [],
      operations: legacyOperations,
    })));
  }
  const runtime = createRuntime(pack, {
    scope,
    kind: "session",
    id: "operator",
    principalId: "operator",
    grants: pack.operations.map(({ name }) => name),
  });
  return async (action: string, args: Args) => {
    const result = await runtime.invoke(action, args);
    assert(result.ok, JSON.stringify(result));
    return result.report;
  };
}

function pause(point: CrashPoint) {
  writeSync(1, `${point}\n`);
  process.kill(process.pid, "SIGSTOP");
}

function pauseTransaction(probe: Case, point: TransactionCrash) {
  const transaction = database.orm.transaction.bind(database.orm);
  database.orm.transaction = async (callback, config) => {
    const result = await transaction(async (tx) => {
      const outcome = await callback(tx);
      if (point === "before_commit") {
        // Confirm both writes have run on this connection before stopping it.
        await assertUncommittedWrites(tx, probe);
        pause(point);
      }
      return outcome;
    }, config);
    if (point === "after_commit") pause(point);
    return result;
  };
}

async function assertUncommittedWrites(reader: Pick<Database["orm"], "select">, probe: Case) {
  const [native] = await reader
    .select()
    .from(nativeRecords)
    .where(and(eq(nativeRecords.scope, probe.scope), eq(nativeRecords.id, probe.ticket)));
  const run = await loadRun(reader, probe);
  assert.equal(native?.values.state, "prepared");
  assert.equal(native?.values._edit_revision, 1);
  assert.equal(run?.revision, 2);
  assert.equal(run?.state.phase, "forward");
  assert.equal(run?.state.index, 1);
  assert.equal(run?.state.receipts[0]?.status, "applied");
}

async function loadRun(
  reader: Pick<Database["orm"], "select">,
  probe: Pick<Case, "scope" | "key">,
) {
  const [run] = await reader
    .select()
    .from(flowRuns)
    .where(and(eq(flowRuns.scope, probe.scope), eq(flowRuns.key, probe.key)));
  assert(run);
  return run;
}

function outputObject(value: JsonValue | undefined) {
  assert(value && typeof value === "object" && !Array.isArray(value));
  return value;
}

async function snapshot(probe: Case) {
  const invoke = await invoker(probe.scope);
  const [record, run] = await Promise.all([
    invoke("read_ticket", { id: probe.ticket }),
    invoke(`read_flow_${flow}`, { request_key: probe.key }),
  ]);
  const native = outputObject(record.output);
  const workflow = outputObject(run.output);
  assert(Array.isArray(workflow.receipts));
  return {
    nativeState: native.state,
    nativeRevision: native.revision,
    flowStatus: workflow.status,
    flowRevision: workflow.revision,
    receipts: workflow.receipts.map((receipt) => {
      const step = outputObject(receipt);
      return { action: step.action, status: step.status };
    }),
  };
}

function startWorker(probe: Case, options: { point?: CrashPoint; revision?: number } = {}) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      fileURLToPath(import.meta.url),
      "worker",
      JSON.stringify(probe),
      options.point ?? "",
      String(options.revision ?? 0),
    ],
    { env: { LINCHKIT_V2_TEST_DATABASE_URL: url }, stdout: "pipe", stderr: "pipe" },
  );
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
  void child.exited.finally(() => clearTimeout(timeout));
  return child;
}

async function waitForPause(child: ReturnType<typeof startWorker>, point: CrashPoint) {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let line = "";
  try {
    while (!line.endsWith("\n")) {
      const { done, value } = await reader.read();
      if (done)
        throw new Error(
          `Worker exited before ${point}: ${await Bun.readableStreamToText(child.stderr)}`,
        );
      line += decoder.decode(value, { stream: true });
    }
    assert.equal(line.trimEnd(), point, `Worker returned without stopping at ${point}`);
  } finally {
    reader.releaseLock();
  }
}

async function retry(probe: Case, requestedRevision = 0) {
  const child = startWorker(probe, { revision: requestedRevision });
  const [exit, out, err] = await Promise.all([
    child.exited,
    Bun.readableStreamToText(child.stdout),
    Bun.readableStreamToText(child.stderr),
  ]);
  assert.equal(exit, 0, err || `Retry exited with ${child.signalCode ?? exit}`);
  const { status, revision } = outputObject(JSON.parse(out));
  return { status, revision };
}

async function stopWorker(child: ReturnType<typeof startWorker>) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await child.exited;
}

async function runProbe(point: TransactionCrash) {
  const scope = crypto.randomUUID();
  const key = crypto.randomUUID();
  const invoke = await invoker(scope);
  const { record: ticket } = await invoke("create_ticket", { label: "Native crash probe" });
  await invoke(`start_flow_${flow}`, { request_key: key, ticket });
  const probe = { scope, key, ticket };
  const initial = {
    nativeState: "draft",
    nativeRevision: 0,
    flowStatus: "ready",
    flowRevision: 0,
    receipts: [],
  };
  const applied = {
    nativeState: "prepared",
    nativeRevision: 1,
    flowStatus: "ready",
    flowRevision: 2,
    receipts: [{ action: transition, status: "applied" }],
  };
  assert.deepEqual(await snapshot(probe), initial);
  const child = startWorker(probe, { point });
  const expected = point === "before_commit" ? initial : applied;
  try {
    await waitForPause(child, point);
    assert.deepEqual(await snapshot(probe), expected);
    await stopWorker(child);
    assert.equal(child.signalCode, "SIGKILL");
    const afterCrash = await snapshot(probe);
    assert.deepEqual(afterCrash, expected);
    const retries = await Promise.all([retry(probe), retry(probe)]);
    for (const report of retries) {
      assert.deepEqual(report, { status: "ready", revision: 2 });
    }
    const afterRetry = await snapshot(probe);
    assert.deepEqual(afterRetry, applied);
    console.log(JSON.stringify({ crashPoint: point, afterCrash, afterRetry }));
  } finally {
    await stopWorker(child);
  }
}

async function runLegacyProbe() {
  const scope = crypto.randomUUID();
  const key = crypto.randomUUID();
  const currentKey = crypto.randomUUID();
  const invoke = await invoker(scope);
  const legacy = await invoker(scope, {});
  const { record: ticket } = await invoke("create_ticket", { label: "Legacy dispatch probe" });
  await legacy(`start_flow_${flow}`, { request_key: key, ticket });
  await invoke(`start_flow_${flow}`, { request_key: currentKey, ticket });
  const probe = { scope, key, ticket };
  const original = (await loadRun(database.orm, probe)).signature;
  assert.match(original, /^[a-f\d]{64}$/);
  const atomic = (await loadRun(database.orm, { scope, key: currentKey })).signature;
  assert.equal(atomic, `native-atomic-v1:${original}`);

  const child = startWorker(probe, { point: "legacy_dispatch" });
  try {
    await waitForPause(child, "legacy_dispatch");
    const pending = {
      nativeState: "prepared",
      nativeRevision: 1,
      flowStatus: "awaiting_verification",
      flowRevision: 1,
      receipts: [{ action: transition, status: "dispatching" }],
    };
    assert.deepEqual(await snapshot(probe), pending);
    await stopWorker(child);
    assert.equal(child.signalCode, "SIGKILL");
    assert.deepEqual(await retry(probe, 1), { status: "awaiting_verification", revision: 1 });
    const afterRetry = await snapshot(probe);
    assert.deepEqual(afterRetry, pending);
    assert.equal((await loadRun(database.orm, probe)).signature, original);
    console.log(JSON.stringify({ crashPoint: "legacy_dispatch", afterRetry }));
  } finally {
    await stopWorker(child);
  }
}

try {
  const [, , mode, input, point, revision] = process.argv;
  if (mode === "worker") {
    assert(input && revision);
    const probe: Case = JSON.parse(input);
    const invoke = await invoker(
      probe.scope,
      point === "legacy_dispatch" ? { afterMutation: () => pause(point) } : undefined,
    );
    if (point === "before_commit" || point === "after_commit") pauseTransaction(probe, point);
    const result = await invoke(advance, { request_key: probe.key, revision: Number(revision) });
    console.log(JSON.stringify(result.output));
  } else {
    await migrateDatabase(database);
    await runProbe("before_commit");
    await runProbe("after_commit");
    await runLegacyProbe();
  }
} finally {
  await database.close();
}
