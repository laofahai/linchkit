import { expect, test } from "bun:test";
import type { Job, JobStore } from "./jobs";
import { createScheduler, parseSchedules, runInvestigationWorker } from "./schedule";

test("the worker enqueues the next complete window while an investigation is running", async () => {
  const schedules = parseSchedules(
    JSON.stringify([
      {
        name: "dispatch",
        organization: "warehouse",
        intervalMinutes: 1,
        source: "fixture",
        question: "Check dispatch delays",
        limit: 5,
      },
    ]),
  );
  const jobs: Job[] = [];
  const secondWindow = Promise.withResolvers<void>();
  let now = Date.parse("2025-01-02T00:03:15Z");
  const enqueue: JobStore["enqueue"] = async ({ maxAttempts = 3, ...input }) => {
    const date = new Date(now);
    const job: Job = {
      ...input,
      id: crypto.randomUUID(),
      maxAttempts,
      attempts: 0,
      status: "queued",
      result: null,
      error: null,
      availableAt: date,
      createdAt: date,
      updatedAt: date,
    };
    jobs.push(job);
    if (jobs.length === 2) secondWindow.resolve();
    return job;
  };
  const schedule = createScheduler({ enqueue }, schedules);
  const started = Promise.withResolvers<void>();
  const finishInvestigation = Promise.withResolvers<boolean>();
  const shutdown = new AbortController();
  const onIterationFailure = () => {
    throw new Error("Unexpected worker error");
  };
  const worker = runInvestigationWorker({
    schedule: () => schedule(now),
    tick: () => {
      started.resolve();
      return finishInvestigation.promise;
    },
    shutdown: shutdown.signal,
    onIterationFailure,
  });
  const deadline = Promise.withResolvers<never>();
  const timeout = setTimeout(
    () => deadline.reject(new Error("The next schedule did not enqueue during the investigation")),
    3_000,
  );
  try {
    await Promise.race([started.promise, deadline.promise]);
    now = Date.parse("2025-01-02T00:04:15Z");
    await Promise.race([secondWindow.promise, deadline.promise]);
    expect(jobs.map(({ key, request }) => ({ key, query: request.query }))).toEqual([
      {
        key: "schedule:dispatch:2025-01-02T00:03:00.000Z",
        query: { from: "2025-01-02T00:02:00.000Z", to: "2025-01-02T00:03:00.000Z", limit: 5 },
      },
      {
        key: "schedule:dispatch:2025-01-02T00:04:00.000Z",
        query: { from: "2025-01-02T00:03:00.000Z", to: "2025-01-02T00:04:00.000Z", limit: 5 },
      },
    ]);
  } finally {
    clearTimeout(timeout);
    shutdown.abort();
    finishInvestigation.resolve(true);
    await worker;
  }
});
