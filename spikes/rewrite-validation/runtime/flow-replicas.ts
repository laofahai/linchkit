// LINCHKIT_V2_TEST_DATABASE_URL=<dedicated local PostgreSQL> bun spikes/rewrite-validation/runtime/flow-replicas.ts
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
assert(
  url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
  "Set LINCHKIT_V2_TEST_DATABASE_URL to a dedicated loopback PostgreSQL database",
);
const scope = crypto.randomUUID();
const database = createDatabase(url);
const worker = fileURLToPath(new URL("./flow-replica-worker.ts", import.meta.url));
const writes = new Map<number, number>();
const reads = new Map<number, number>();
const reached = Promise.withResolvers<void>();
const verified = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const id = Number(new URL(request.url).pathname.slice(1));
    if (request.method === "POST") {
      writes.set(id, (writes.get(id) ?? 0) + 1);
      if (id === 1) {
        reached.resolve();
        await release.promise;
      }
      return new Response();
    }
    reads.set(id, (reads.get(id) ?? 0) + 1);
    if (id === 2 && writes.has(id) && !verificationOwnerKilled) {
      verified.resolve();
      await release.promise;
    }
    return Response.json({ id, sent: writes.has(id) });
  },
});
let verificationOwnerKilled = false;
type WorkerOptions = {
  actor?: "agent" | "session";
  pauseBeforeClaim?: boolean;
  rawResult?: boolean;
};

function start(operation: string, input: Record<string, unknown>, options: WorkerOptions = {}) {
  return Bun.spawn([process.execPath, "--no-env-file", worker, operation, JSON.stringify(input)], {
    env: {
      LINCHKIT_V2_TEST_DATABASE_URL: url,
      REPLICA_SCOPE: scope,
      REPLICA_HOST: server.url.origin,
      REPLICA_ACTOR: options.actor ?? "session",
      ...(options.pauseBeforeClaim && { REPLICA_PAUSE_BEFORE_CLAIM: "1" }),
      ...(options.rawResult && { REPLICA_RAW_RESULT: "1" }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}
async function result(child: ReturnType<typeof start>) {
  const deadline = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    const [exit, out, err] = await Promise.all([
      child.exited,
      readOutput(child.stdout),
      new Response(child.stderr).text(),
    ]);
    assert.equal(exit, 0, err || `Worker exited with ${child.signalCode ?? exit}`);
    return JSON.parse(out);
  } finally {
    clearTimeout(deadline);
  }
}

async function readOutput(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let output = "";
  // The pre-claim marker is read separately before the paused process continues.
  for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  return output + decoder.decode();
}
const invoke = (op: string, args: Record<string, unknown>, options?: WorkerOptions) =>
  result(start(op, args, options));

async function prepare(id: number, actor: WorkerOptions["actor"] = "session") {
  const key = { request_key: crypto.randomUUID() };
  const call = (op: string, args: Record<string, unknown>) => invoke(op, args, { actor });
  const ticket = (await call("create_ticket", { label: "Replica probe", ...key })).record;
  await call("start_flow_delivery", { ...key, ticket, remote: id });
  const advance = (revision: number) => call("advance_flow_delivery", { ...key, revision });
  const read = async () => (await call("read_flow_delivery", key)).output;
  await Promise.all([advance(0), advance(0)]);
  const prepared = await read();
  assert.equal(prepared.revision, 2);
  assert.equal(prepared.receipts.length, 1);
  assert.equal(prepared.receipts[0].status, "applied");
  const native = (await call("read_ticket", { id: ticket })).output;
  assert.equal(native.state, "prepared");
  assert.equal(native.revision, 1);
  return { advance, key, native, prepared, read };
}

async function raceToBarrier(child: ReturnType<typeof start>, barrier: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      barrier,
      child.exited.then(async () => {
        throw new Error(
          `Worker exited before crash point: ${await new Response(child.stderr).text()}`,
        );
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for worker crash point")),
          15000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitBeforeClaim(child: ReturnType<typeof start>) {
  const reader = child.stdout.getReader();
  try {
    const marker = async () => {
      const decoder = new TextDecoder();
      let line = "";
      while (!line.endsWith("\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Worker exited without a pre-claim signal");
        line += decoder.decode(value, { stream: true });
      }
      assert.equal(line, "before_host_claim\n");
    };
    await raceToBarrier(child, marker());
  } finally {
    reader.releaseLock();
  }
}

async function probeMismatchedReceipt() {
  const intended = 5;
  const other = 7;
  const { advance, key, prepared, read } = await prepare(intended);
  const owner = start(
    "advance_flow_delivery",
    { ...key, revision: prepared.revision },
    { pauseBeforeClaim: true },
  );
  try {
    await waitBeforeClaim(owner);
    const inflight = await read();
    assert.equal(inflight.revision, 3);
    const hostKey = inflight.receipts[1].hostRequestKey;
    assert(hostKey);
    assert.equal(await invoke("receipt", { key: hostKey }), null);
    await invoke("send_remote", { id: other, request_key: hostKey });
    assert.equal((await invoke("receipt", { key: hostKey })).status, "verified");
    owner.kill("SIGKILL");
    await owner.exited;
    assert.equal(owner.signalCode, "SIGKILL");

    const checks = await Promise.all([advance(3), advance(3)]);
    for (const { output } of checks) {
      assert.equal(output.status, "awaiting_verification");
      assert.equal(output.revision, 3);
    }
    const persisted = await read();
    assert.equal(persisted.revision, 3);
    assert.equal(persisted.receipts[1].status, "dispatching");
    assert.equal((await invoke("receipt", { key: hostKey })).status, "verified");
    assert.equal(writes.get(other), 1);
    assert.equal(writes.get(intended) ?? 0, 0);
    assert.equal(reads.get(intended) ?? 0, 0);
    console.log(
      JSON.stringify({
        mismatchedReceipt: "verified",
        flowStatus: persisted.status,
        intendedHostWrites: writes.get(intended) ?? 0,
        revision: persisted.revision,
      }),
    );
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await owner.exited;
  }
}

async function probeDelegatedHandoff() {
  const id = 6;
  const { key, prepared, read } = await prepare(id, "agent");
  const owner = start(
    "advance_flow_delivery",
    { ...key, revision: prepared.revision },
    { actor: "agent", pauseBeforeClaim: true },
  );
  try {
    await waitBeforeClaim(owner);
    const inflight = await read();
    assert.equal(inflight.revision, 3);
    const hostKey = inflight.receipts[1].hostRequestKey;
    assert(hostKey);
    owner.kill("SIGKILL");
    await owner.exited;
    assert.equal(owner.signalCode, "SIGKILL");

    const before = (await invoke("read_flow_delivery", key)).output;
    assert.equal(before.ownedByCaller, false);
    assert.equal(before.canTakeover, true, "The principal must be able to recover this handoff");
    const { output: recovered } = await invoke("takeover_flow_delivery", { ...key, revision: 3 });
    assert.equal(recovered.status, "ready");
    assert.equal(recovered.revision, 4);
    assert.equal(recovered.ownedByCaller, true);
    assert.equal(recovered.takenOver, true);
    assert.equal(recovered.receipts[1].status, "not_dispatched");
    assert.equal(recovered.receipts[1].error, "dispatch_interrupted_before_host");
    assert.equal(writes.get(id) ?? 0, 0);
    assert.equal(reads.get(id) ?? 0, 0);

    const oldActor = { actor: "agent", rawResult: true } as const;
    const oldReceipt = await invoke("receipt", { key: hostKey }, oldActor);
    assert.equal(oldReceipt.status, "not_dispatched");
    assert.equal(oldReceipt.retryAllowed, false);
    assert.deepEqual(await invoke("read_flow_delivery", key, oldActor), {
      ok: false,
      error: "record_unavailable",
    });
    assert.deepEqual(await invoke("advance_flow_delivery", { ...key, revision: 4 }, oldActor), {
      ok: false,
      error: "record_unavailable",
    });
    assert.deepEqual(await invoke("send_remote", { id, request_key: hostKey }, oldActor), {
      ok: false,
      error: "host_access_denied",
    });
    assert.equal(writes.get(id) ?? 0, 0);

    const { output: completed } = await invoke("advance_flow_delivery", { ...key, revision: 4 });
    assert.equal(completed.status, "completed");
    assert.equal(completed.revision, 6);
    const newHostKey = completed.receipts[1].hostRequestKey;
    assert(newHostKey);
    assert.notEqual(newHostKey, hostKey);
    assert.equal((await invoke("receipt", { key: newHostKey })).status, "verified");
    assert.equal(writes.get(id), 1);
    console.log(
      JSON.stringify({
        delegatedOwner: "SIGKILL",
        afterTakeover: recovered.status,
        afterRetry: completed.status,
        hostWrites: writes.get(id),
        revision: completed.revision,
      }),
    );
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await owner.exited;
  }
}

try {
  await migrateDatabase(database);
  for (const id of [1, 2]) {
    const { advance, key, native, prepared, read } = await prepare(id);
    const owner = start("advance_flow_delivery", { ...key, revision: prepared.revision });
    try {
      await raceToBarrier(owner, id === 1 ? reached.promise : verified.promise);
      const inflight = await read();
      assert.equal(inflight.status, "awaiting_verification");
      assert.equal(inflight.revision, 3);
      const hostKey = inflight.receipts[1].hostRequestKey;
      const receipt = await invoke("receipt", { key: hostKey });
      assert.equal(receipt.status, id === 1 ? "pending" : "verified");
      assert.equal((await advance(prepared.revision)).output.revision, 3);
      if (id === 1) assert.equal((await advance(3)).output.status, "awaiting_verification");
      owner.kill("SIGKILL");
      await owner.exited;
      assert.equal(owner.signalCode, "SIGKILL");
      if (id === 2) verificationOwnerKilled = true;
      const resumed = (await advance(3)).output;
      assert.equal(resumed.status, id === 1 ? "awaiting_verification" : "completed");
      assert.equal((await read()).status, resumed.status);
      assert.equal((await advance(resumed.revision)).output.revision, resumed.revision);
      assert.equal(writes.get(id), 1);
      console.log(
        JSON.stringify({
          hostReceipt: receipt.status,
          afterCrash: resumed.status,
          hostWrites: writes.get(id),
          nativeState: native.state,
          nativeRevision: native.revision,
          revision: resumed.revision,
        }),
      );
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await owner.exited;
    }
  }
  for (const id of [3, 4]) {
    const { advance, key, prepared, read } = await prepare(id);
    const owner = start(
      "advance_flow_delivery",
      { ...key, revision: prepared.revision },
      { pauseBeforeClaim: true },
    );
    try {
      await waitBeforeClaim(owner);
      const inflight = await read();
      assert.equal(inflight.status, "awaiting_verification");
      assert.equal(inflight.revision, 3);
      const hostKey = inflight.receipts[1].hostRequestKey;
      assert(hostKey);
      assert.equal(await invoke("receipt", { key: hostKey }), null);
      if (id === 3) {
        owner.kill("SIGKILL");
        await owner.exited;
        assert.equal(owner.signalCode, "SIGKILL");
      }

      await Promise.all([advance(3), advance(3)]);
      const recovered = await read();
      assert.equal(
        recovered.status,
        "ready",
        "A pre-claim interruption must permit an explicit retry",
      );
      assert.equal(recovered.revision, 4);
      assert.equal(recovered.receipts[1].status, "not_dispatched");
      assert.equal(recovered.receipts[1].error, "dispatch_interrupted_before_host");
      const closed = await invoke("receipt", { key: hostKey });
      assert.equal(closed.status, "not_dispatched");
      assert.equal(closed.retryAllowed, false);

      if (id === 4) {
        assert(process.kill(owner.pid, "SIGCONT"));
        const stale = await result(owner);
        assert.equal(stale.output.status, "ready");
        assert.equal(stale.output.revision, 4);
      }
      assert.equal((await advance(3)).output.revision, 4);
      assert.equal(writes.get(id) ?? 0, 0);
      assert.equal(reads.get(id) ?? 0, 0);

      await Promise.all([advance(4), advance(4)]);
      const completed = await read();
      assert.equal(completed.status, "completed");
      assert.equal(completed.revision, 6);
      const newHostKey = completed.receipts[1].hostRequestKey;
      assert(newHostKey);
      assert.notEqual(newHostKey, hostKey);
      assert.equal((await invoke("receipt", { key: newHostKey })).status, "verified");
      assert.equal((await invoke("receipt", { key: hostKey })).retryAllowed, false);
      assert.equal(writes.get(id), 1);
      console.log(
        JSON.stringify({
          signal: id === 3 ? "SIGKILL" : "SIGCONT",
          oldHostReceipt: closed.status,
          afterRecovery: recovered.status,
          afterRetry: completed.status,
          hostWrites: writes.get(id),
          revision: completed.revision,
        }),
      );
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await owner.exited;
    }
  }
  await probeMismatchedReceipt();
  await probeDelegatedHandoff();
} finally {
  release.resolve();
  await server.stop(true);
  await database.close();
}
