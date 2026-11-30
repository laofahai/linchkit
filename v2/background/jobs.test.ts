import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createWorkerTick } from "./execute";
import {
  createInvestigationRunner,
  type InvestigationResult,
  parseInvestigationRequest,
} from "./investigation";
import { type ClaimedJob, createJobStore, JobKeyConflict, type JobStore } from "./jobs";
import { fixtureAgent, fixtureSource } from "./providers";
import { createScheduler, parseSchedules } from "./schedule";

const databaseUrl = process.env.LINCHKIT_TEST_DATABASE_URL ?? "";
const request = parseInvestigationRequest({
  question: "Are there unusual delays?",
  source: "fixture",
  query: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z", limit: 10 },
});

test.skipIf(!databaseUrl)(
  "durable job: idempotency, fencing, restart, cancellation and schedule",
  async () => {
    const database = createDatabase(databaseUrl);
    const worker = createDatabase(databaseUrl);
    const organization = `test:${crypto.randomUUID()}`;
    const jobs = createJobStore(database.client);
    const workerJobs = createJobStore(worker.client);
    let migrated = false;
    try {
      await migrateDatabase(database);
      migrated = true;
      const input = { organization, key: "scan", request };
      const [first, duplicate] = await Promise.all([jobs.enqueue(input), jobs.enqueue(input)]);
      expect(first.id).toBe(duplicate.id);
      await expect(
        jobs.enqueue({
          ...input,
          request: { ...request, question: "Different question" },
        }),
      ).rejects.toBeInstanceOf(JobKeyConflict);
      expect(await jobs.get("another-org", first.id)).toBeNull();
      expect(await jobs.get(organization, "invalid")).toBeNull();

      const abandoned = await workerJobs.claim("first-process", 100);
      expect(abandoned?.id).toBe(first.id);
      if (!abandoned) throw new Error("Missing leased job");
      expect(await jobs.claim("concurrent", 2000)).toBeNull();
      await worker.close();
      await Bun.sleep(150);

      const run = createInvestigationRunner(new Map([["fixture", fixtureSource]]), fixtureAgent);
      expect(await jobs.renew(abandoned.id, abandoned.token, 1000)).toBe(false);
      const tick = createWorkerTick(jobs, run, {
        worker: "replacement-process",
        shutdown: new AbortController().signal,
        leaseMs: 1000,
        timeoutMs: 1000,
      });
      expect(await tick()).toBe(true);
      const result = await jobs.get(organization, first.id);
      expect(result).toMatchObject({
        status: "succeeded",
        attempts: 2,
        result: { evidence: [{ id: "fixture-1" }] },
      });
      if (!result?.result) throw new Error("Missing recorded result");
      expect(await jobs.complete(abandoned.id, abandoned.token, result.result)).toBe(false);

      const next = await jobs.enqueue({ ...input, key: "cancel" });
      expect(await jobs.cancel("another-org", next.id)).toBeNull();
      expect(await jobs.cancel(organization, next.id)).toMatchObject({ status: "cancelled" });

      const schedules = parseSchedules(
        JSON.stringify([
          {
            name: "dispatch",
            organization,
            intervalMinutes: 60,
            source: "fixture",
            question: request.question,
            limit: 5,
          },
        ]),
      );
      const now = Date.parse("2025-01-02T00:12:00Z");
      await createScheduler(jobs, schedules)(now);
      await createScheduler(jobs, schedules)(now);
      const job = await jobs.claim("replacement-process", 2000);
      expect(job).toMatchObject({
        organization,
        key: "schedule:dispatch:2025-01-02T00:00:00.000Z",
        request: { query: { from: "2025-01-01T23:00:00.000Z", to: "2025-01-02T00:00:00.000Z" } },
      });
      expect(await jobs.claim("concurrent", 2000)).toBeNull();
    } finally {
      try {
        if (migrated) {
          await database.client`DELETE FROM v2_investigation_jobs WHERE organization = ${organization}`;
        }
      } finally {
        await Promise.allSettled([database.close(), worker.close()]);
      }
    }
  },
);

test.skipIf(!databaseUrl)(
  "a lease cannot renew or settle after waiting past expiry",
  async () => {
    const database = createDatabase(databaseUrl);
    const worker = createDatabase(databaseUrl);
    const organization = `lock:${crypto.randomUUID()}`;
    const source = `lease-lock-${crypto.randomUUID()}`;
    const jobRequest = { ...request, source };
    const jobs = createJobStore(database.client);
    const result: InvestigationResult = {
      status: "no_finding",
      summary: "No delays in the fixture window.",
      source,
      query: request.query,
      reviewedObservations: 1,
      evidence: [],
    };
    const mutations = {
      renew: (store: JobStore, job: ClaimedJob) => store.renew(job.id, job.token, 10_000),
      complete: (store: JobStore, job: ClaimedJob) => store.complete(job.id, job.token, result),
      fail: (store: JobStore, job: ClaimedJob) => store.fail(job.id, job.token, "timeout", 500),
    };
    const connections: Awaited<ReturnType<typeof worker.client.reserve>>[] = [];
    const writes: Promise<boolean>[] = [];
    let migrated = false;
    try {
      await migrateDatabase(database);
      migrated = true;
      const replicas = await Promise.all(
        Object.entries(mutations).map(async ([name, mutate]) => {
          const connection = await worker.client.reserve();
          connections.push(connection);
          const [backend] = await connection<{ pid: number }[]>`select pg_backend_pid() as pid`;
          if (!backend) throw new Error("Missing worker backend");
          await jobs.enqueue({ organization, key: name, request: jobRequest });
          return { ...backend, name, mutate, store: createJobStore(connection) };
        }),
      );
      const owners: Array<(typeof replicas)[number] & { job: ClaimedJob }> = [];
      for (const replica of replicas) {
        const job = await replica.store.claim(replica.name, 1_500, [source]);
        if (!job) throw new Error("Missing lease for lock probe");
        owners.push({ ...replica, job });
      }
      await database.client.begin(async (lock) => {
        await lock`select id from v2_investigation_jobs where organization = ${organization} for update`;
        for (const { mutate, store, job } of owners) writes.push(mutate(store, job));
        const backendIds = owners.map(({ pid }) => pid);
        const deadline = Date.now() + 2500;
        while (true) {
          const waiting = await database.client<{ pid: number; started: Date }[]>`
          select pid, query_start as started from pg_stat_activity
          where pid = any(${database.client.array(backendIds)}::int[]) and wait_event_type = 'Lock'
        `;
          if (waiting.length === owners.length) {
            const [timing] = await lock<{ lease: Date }[]>`
            select min(lease_until) as lease from v2_investigation_jobs where organization = ${organization}
          `;
            if (!timing) throw new Error("Missing lease deadline");
            expect(waiting.every(({ started }) => started < timing.lease)).toBe(true);
            break;
          }
          if (Date.now() >= deadline)
            throw new Error("Lease requests did not wait on their row locks");
          await Bun.sleep(10);
        }
        await lock`
        select pg_sleep(greatest(0, extract(epoch from max(lease_until) - clock_timestamp())) + 0.025)
        from v2_investigation_jobs where organization = ${organization}
      `;
      });
      expect(await Promise.all(writes)).toEqual([false, false, false]);
      for (const { job } of owners) {
        expect(await jobs.get(organization, job.id)).toMatchObject({
          status: "running",
          attempts: 1,
          result: null,
          error: null,
        });
      }
      const replacements = await Promise.all(
        owners.map(() => jobs.claim("replacement-worker", 10_000, [source])),
      );
      for (const replacement of replacements)
        expect(replacement).toMatchObject({ status: "running", attempts: 2 });
      expect(new Set(replacements.map((job) => job?.id))).toEqual(
        new Set(owners.map(({ job }) => job.id)),
      );
      for (const { job, mutate } of owners) {
        const replacement = replacements.find((reclaimed) => reclaimed?.id === job.id);
        if (!replacement) throw new Error("Replacement worker did not reclaim the job");
        expect(await mutate(jobs, replacement)).toBe(true);
      }
    } finally {
      try {
        await Promise.allSettled(writes);
        for (const connection of connections) connection.release();
        if (migrated) {
          await database.client`delete from v2_investigation_jobs where organization = ${organization}`;
        }
      } finally {
        await Promise.allSettled([database.close(), worker.close()]);
      }
    }
  },
  10_000,
);

test.skipIf(!databaseUrl)("a locked expired job cannot block an unrelated claim", async () => {
  const database = createDatabase(databaseUrl);
  const worker = createDatabase(databaseUrl);
  const organization = `sweep:${crypto.randomUUID()}`;
  const blockedOrganization = `${organization}:blocked`;
  const source = `sweep-${crypto.randomUUID()}`;
  const blockedSource = `${source}-blocked`;
  const jobRequest = { ...request, source };
  const jobs = createJobStore(database.client);
  const peer = createJobStore(worker.client);
  let migrated = false;
  let concurrentClaim: ReturnType<JobStore["claim"]> | undefined;
  try {
    await migrateDatabase(database);
    migrated = true;
    const expired = await jobs.enqueue({
      organization: blockedOrganization,
      key: "final-attempt",
      request: { ...jobRequest, source: blockedSource },
      maxAttempts: 1,
    });
    expect(await jobs.claim("expired-owner", 100, [blockedSource])).toMatchObject({
      id: expired.id,
    });
    const ready = await jobs.enqueue({ organization, key: "other-work", request: jobRequest });

    await database.client.begin(async (lock) => {
      await lock`select id from v2_investigation_jobs where id = ${expired.id} for update`;
      await lock`
        select pg_sleep(greatest(0, extract(epoch from lease_until - clock_timestamp())) + 0.025)
        from v2_investigation_jobs where id = ${expired.id}
      `;
      concurrentClaim = peer.claim("independent-worker", 5_000, [source]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The expired job blocked the claim")), 1_000);
        });
        expect(await Promise.race([concurrentClaim, deadline])).toMatchObject({ id: ready.id });
        expect(await jobs.get(blockedOrganization, expired.id)).toMatchObject({
          status: "running",
        });
      } finally {
        clearTimeout(timer);
      }
    });

    expect(await peer.claim("sweep-worker", 5_000, [source])).toBeNull();
    expect(await jobs.get(blockedOrganization, expired.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "lease_expired",
    });
  } finally {
    try {
      await concurrentClaim?.catch(() => {});
      if (migrated) {
        await database.client`
          delete from v2_investigation_jobs where organization in (${organization}, ${blockedOrganization})
        `;
      }
    } finally {
      await Promise.allSettled([database.close(), worker.close()]);
    }
  }
});
