import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { parseInvestigationRequest } from "./investigation";
import { JobKeyConflict, type JobStore } from "./jobs";

const scheduleSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
  organization: z.string().trim().min(1).max(200),
  intervalMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60),
  source: z.string().trim().min(1).max(120),
  question: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(100),
});

type Schedule = z.infer<typeof scheduleSchema>;

export function parseSchedules(value: string | undefined): Schedule[] {
  if (!value) return [];
  try {
    const schedules = z.array(scheduleSchema).max(100).parse(JSON.parse(value));
    const names = schedules.map(({ name, organization }) => JSON.stringify([organization, name]));
    if (new Set(names).size !== schedules.length) throw new Error("Duplicate schedule names");
    return schedules;
  } catch {
    throw new Error("Invalid LINCHKIT_INVESTIGATION_SCHEDULES");
  }
}

export function createScheduler(store: Pick<JobStore, "enqueue">, schedules: readonly Schedule[]) {
  const lastSlots = new Map<Schedule, number>();

  return async (now = Date.now()) => {
    for (const schedule of schedules) {
      const interval = schedule.intervalMinutes * 60_000;
      // Resume at the most recent complete window, avoiding an unbounded catch-up burst.
      const slotEnd = Math.floor(now / interval) * interval;
      if (lastSlots.get(schedule) === slotEnd) continue;
      const to = new Date(slotEnd).toISOString();
      try {
        await store.enqueue({
          organization: schedule.organization,
          key: `schedule:${schedule.name}:${to}`,
          request: parseInvestigationRequest({
            question: schedule.question,
            source: schedule.source,
            query: { from: new Date(slotEnd - interval).toISOString(), to, limit: schedule.limit },
          }),
        });
      } catch (error) {
        // A configuration update applies to future slots. It cannot replace an in-flight job.
        if (!(error instanceof JobKeyConflict)) throw error;
      }
      lastSlots.set(schedule, slotEnd);
    }
  };
}

export async function runInvestigationWorker({
  schedule,
  tick,
  shutdown,
  onIterationFailure,
}: {
  schedule?: () => Promise<void>;
  tick: (() => Promise<boolean>) | null;
  shutdown: AbortSignal;
  onIterationFailure: () => void;
}) {
  async function repeat(iterate: (() => Promise<boolean> | Promise<void>) | null, idleMs: number) {
    while (!shutdown.aborted) {
      let delay = idleMs;
      try {
        if (await iterate?.()) continue;
      } catch {
        onIterationFailure();
        delay = 1_000;
      }
      await sleep(delay, undefined, { signal: shutdown }).catch((error) => {
        if (!shutdown.aborted) throw error;
      });
    }
  }

  await Promise.all([schedule && repeat(schedule, 1_000), repeat(tick, tick ? 500 : 1_000)]);
}
