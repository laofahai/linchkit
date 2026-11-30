import { InvestigationError, type InvestigationRunner } from "./investigation";
import type { JobFailure, JobStore } from "./jobs";
import { withRuntimeSpan } from "./telemetry";

interface WorkerOptions {
  worker: string;
  sources?: readonly string[];
  shutdown: AbortSignal;
  leaseMs: number;
  timeoutMs: number;
}

async function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function createWorkerTick(
  store: JobStore,
  run: InvestigationRunner,
  options: WorkerOptions,
) {
  const { worker, shutdown, leaseMs, timeoutMs } = options;
  return async () => {
    if (shutdown.aborted) return false;
    const job = await store.claim(worker, leaseMs, options.sources);
    if (!job) return false;
    await withRuntimeSpan(
      "linchkit.investigation.execute",
      { "linchkit.job.id": job.id, "linchkit.job.attempt": job.attempts },
      async () => {
        const leaseLost = new AbortController();
        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([leaseLost.signal, timeout, shutdown]);
        let renewing = false;
        const heartbeat = setInterval(
          async () => {
            if (renewing || signal.aborted) return;
            renewing = true;
            try {
              if (!(await store.renew(job.id, job.token, leaseMs))) leaseLost.abort();
            } catch {
              leaseLost.abort();
            } finally {
              renewing = false;
            }
          },
          Math.max(1, Math.floor(leaseMs / 3)),
        );
        try {
          signal.throwIfAborted();
          const result = await withAbort(run(job.organization, job.request, signal), signal);
          signal.throwIfAborted();
          await store.complete(job.id, job.token, result);
        } catch (error) {
          if (shutdown.aborted || leaseLost.signal.aborted) return;
          const failure: JobFailure = timeout.aborted
            ? "timeout"
            : error instanceof InvestigationError
              ? error.code
              : "execution_failed";
          const retryDelay = Math.min(300_000, 1_000 * 2 ** (job.attempts - 1));
          await store.fail(job.id, job.token, failure, retryDelay);
          throw new Error(failure);
        } finally {
          clearInterval(heartbeat);
        }
      },
      job.traceContext ?? undefined,
    );
    return true;
  };
}
