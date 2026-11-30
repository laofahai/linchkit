import assert from "node:assert/strict";
import { createJobStore } from "../../../v2/background/jobs";
import { createIdentityStore } from "../../../v2/identity";
import { createDatabase } from "../../../v2/storage/database";
import { createPack } from "../../../v2/templates/receiving";
import { verifyReceivingReview } from "./verify_receiving_review";

const organization = "warehouse";
const password = "LinchKit-local-receiving";
const reviewer = "process-reviewer";
const owner = "receiving-process-owner";
const sourceName = "receiving-records";
const question =
  "请核查本窗收货申请，找出负责人需要关注的重复现象。如有发现，请用业务语言说明原始记录支持的数量、值得复核的事项，以及哪些原因尚无法判断。";
const origin = new URL(process.env.LINCHKIT_URL ?? "http://127.0.0.1:3196");
const dbUrl = new URL(process.env.DATABASE_URL ?? "");
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(dbUrl.hostname, "127.0.0.1");
assert.equal(dbUrl.pathname, "/linchkit");
if (process.argv[2] !== "--synthetic-receiving")
  throw new Error("Use --synthetic-receiving only with the isolated receiving rehearsal");
const database = createDatabase(dbUrl.href);
const pack = createPack();
const entity = pack.entities[0];
const store = createJobStore(database.client);

async function signIn(username: string) {
  const response = await fetch(new URL("/api/sign-in", origin), {
    method: "POST",
    headers: { origin: origin.origin },
    body: new URLSearchParams({ organization, username, password }),
    redirect: "manual",
  });
  assert.equal(response.status, 303);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  return cookie;
}
async function action(cookie: string, name: string, input: Record<string, unknown>) {
  const response = await fetch(new URL("/api/actions/" + name, origin), {
    method: "POST",
    headers: { origin: origin.origin, cookie, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  assert.equal(result.ok, true, JSON.stringify({ name, error: result.error }));
  return result.report.output;
}

try {
  // Match this web deployment to its database before adding rehearsal records.
  const warehouse = await signIn("warehouse");
  const supervisor = await signIn("supervisor");
  const rows = await fetch(new URL("/api/collections/read_receiving_request", origin), {
    headers: { cookie: warehouse },
  }).then((r) => r.json());
  assert(rows.records?.length);
  const id = rows.records[0].id;
  const matching =
    await database.client`select id from linchkit_native_records where scope=${organization} and model=${JSON.stringify([pack.namespace, entity.name])} and id=${id}`;
  assert.equal(
    matching.length,
    1,
    "The web origin and database must contain the same receiving application",
  );
  const channels = await fetch(
    new URL(
      "/api/relations/create_receiving_request/category_id?q=" + encodeURIComponent("本地供应商"),
      origin,
    ),
    { headers: { cookie: warehouse } },
  ).then((r) => r.json());
  const category = channels.options.find((o: { label: string }) => o.label === "本地供应商")?.id;
  assert(Number.isSafeInteger(category));
  await createIdentityStore(database.orm).bootstrap({
    organization,
    username: reviewer,
    password,
    role: "member",
    grants: ["investigate", "read_receiving_request"],
  });
  await createIdentityStore(database.orm).bootstrap({
    organization,
    username: owner,
    password,
    role: "member",
    grants: ["investigate", "review_organization_proposal", "read_receiving_request"],
  });
  const intervalMinutes = 2;
  const intervalMs = intervalMinutes * 60_000;
  const nextWindow = () => Math.floor(Date.now() / intervalMs) * intervalMs + intervalMs;
  const reuse = process.argv[3] === "--completed-window";
  if (!reuse) {
    if (nextWindow() - Date.now() < 85_000) await Bun.sleep(nextWindow() - Date.now() + 60);
    // Controlled cohorts exercise real business actions. The analysis only receives record snapshots.
    const samples = [
      ["分装纸盒", 48, 40],
      ["标签纸", 12, 0],
      ["内衬袋", 60, 54],
      ["扎带包", 30, 0],
      ["防震袋", 18, 16],
      ["封箱胶带", 24, 0],
    ] as const;
    const batch = crypto.randomUUID();
    for (const [name, quantity, amended] of samples) {
      const created = await action(warehouse, "create_receiving_request", {
        label: name,
        quantity,
        category_id: category,
        request_key: batch + name,
      });
      const id = created.id;
      await action(warehouse, "submit_receiving_request", { id });
      if (amended) {
        const original = await action(supervisor, "read_receiving_request", { id });
        const rejected = await action(supervisor, "reject_receiving_request", {
          id,
          revision: original.revision,
        });
        await action(warehouse, "amend_receiving_request", {
          id,
          revision: rejected.revision,
          quantity: amended,
        });
        await action(warehouse, "resubmit_receiving_request", { id });
      }
      const reviewed = await action(supervisor, "read_receiving_request", { id });
      await action(supervisor, "approve_receiving_request", { id, revision: reviewed.revision });
    }
    await Bun.sleep(nextWindow() - Date.now() + 100);
  }
  const end = Math.floor(Date.now() / intervalMs) * intervalMs;
  const name = "receiving-review";
  const worker = Bun.spawn([process.execPath, "v2/worker.ts"], {
    env: {
      ...process.env,
      DATABASE_URL: dbUrl.href,
      LINCHKIT_WORKER_FIXTURE: "false",
      LINCHKIT_INVESTIGATION_MODULE: Bun.fileURLToPath(
        new URL("./receiving-review-provider.ts", import.meta.url),
      ),
      LINCHKIT_INVESTIGATION_ORGANIZATION: organization,
      LINCHKIT_INVESTIGATION_SCHEDULES: JSON.stringify([
        { name, organization, source: sourceName, intervalMinutes, question, limit: 100 },
      ]),
      LINCHKIT_OPENOBSERVE_SOURCE: "",
      LINCHKIT_OBSERVATIONS_FILE: "",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  const key = `schedule:${name}:${new Date(end).toISOString()}`;
  let job: Awaited<ReturnType<typeof store.get>> = null;
  try {
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline && worker.exitCode === null) {
      const [scheduled] =
        await database.client`select id from v2_investigation_jobs where organization=${organization} and key=${key}`;
      if (scheduled) job = await store.get(organization, scheduled.id);
      if (job && ["succeeded", "failed"].includes(job.status)) break;
      await Bun.sleep(250);
    }
  } finally {
    worker.kill("SIGTERM");
    await worker.exited;
  }
  assert.equal(job?.status, "succeeded", job?.error ?? undefined);
  const finding = job?.result;
  assert(
    finding && finding.status === "finding",
    "The cohort should yield an evidence-backed finding",
  );
  assert(finding.evidence.length > 0);
  const inspected = await verifyReceivingReview(origin, job.id, password);
  const linked = finding.evidence.map((item) => {
    assert.equal(item.recordRef?.reader, "read_receiving_request");
    assert(item.recordRef?.id);
    return item.recordRef.id;
  });
  assert.deepEqual(inspected.map((record) => record.id).sort(), linked.sort());
  assert(inspected.every((record) => record.name?.trim()));

  // A human proposes a manual change. Keep approval and evidence of execution distinct.
  const investigator = await signIn(reviewer);
  const decisionMaker = await signIn(owner);
  const proposalsPath = `/api/jobs/${job.id}/proposals`;
  async function request(cookie: string, path: string, body?: object) {
    return fetch(new URL(path, origin), {
      method: body ? "POST" : "GET",
      headers: { origin: origin.origin, cookie, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  }
  const evidenceIds = finding.evidence.map((item) => item.id).sort();
  const created = await request(investigator, proposalsPath, {
    target: "organization",
    kind: "configuration",
    resource: "收货复查清单",
    baseRevision: "receiving-checklist-v1",
    diff: "在本地试点的复查清单中增加原单编号和复核说明，由流程负责人核实调查发现。",
    expected: "从清单启用后的独立样本核对原单和复核说明的完整性。",
    evidenceIds,
  });
  assert.equal(created.status, 201);
  const proposal = await created.json();
  assert.equal(proposal.jobId, job.id);
  assert.deepEqual(proposal.change.evidenceIds, evidenceIds);
  const path = `/api/proposals/${proposal.id}`;
  const decision = { decision: "approved" };
  assert.equal((await request(investigator, `${path}/decision`, decision)).status, 403);
  const approved = await request(decisionMaker, `${path}/decision`, decision);
  assert.equal(approved.status, 200);
  const recorded = await approved.json();
  assert.equal(recorded.status, "approved");
  assert.notEqual(recorded.proposedBy, recorded.decision.actor);
  const listed = await request(investigator, proposalsPath);
  assert.equal(listed.status, 200);
  const saved = (await listed.json()).find((item: { id: string }) => item.id === proposal.id);
  assert.deepEqual(saved, recorded);
  const execution = await request(investigator, `${path}/execution`);
  assert.equal(execution.status, 200);
  assert.deepEqual(await execution.json(), { receipt: null, current: null });
  console.log(
    JSON.stringify({
      url: origin.origin + "/investigations?job=" + job.id,
      username: reviewer,
      result: finding,
      handoff: {
        id: proposal.id,
        decision: recorded.status,
        execution: "awaiting_external_change",
      },
    }),
  );
} finally {
  await database.close();
}
