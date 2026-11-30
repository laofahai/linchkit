import type postgres from "postgres";
import type { Database } from "../storage/database";
import type { NativeEventBinding, NativeRecordEvent } from "./types";

type DeliveryFailure = "handler_failed" | "timeout";
type Claim = {
  event: NativeRecordEvent;
  subscriberId: string;
  subscriberVersion: string;
  attempts: number;
  token: string;
};

function checkDuration(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86_400_000)
    throw new Error("Invalid native event delivery duration");
}

export function createEventDeliveryStore(sql: postgres.Sql, binding: NativeEventBinding) {
  const hasSubscribers = binding.subscribers.length > 0;
  const targets = JSON.stringify(
    binding.subscribers.map(({ id, entity, version }) => ({ id, entity, version })),
  );
  const eligible = sql`
    JOIN linchkit_native_record_events e ON e.id = d.event_id
    WHERE e.namespace = ${binding.namespace} AND EXISTS (
      SELECT 1 FROM jsonb_to_recordset(${targets}::jsonb) AS target(id text, entity text, version text)
      WHERE target.id = d.subscriber_id AND target.version = d.subscriber_version
        AND target.entity = e.entity
    )`;

  function activeLease({ event, token }: Claim) {
    return sql`(
      WITH owned AS MATERIALIZED (
        SELECT id, lease_until FROM linchkit_native_event_deliveries
        WHERE id = ${event.deliveryId} AND status = 'running' AND lease_token = ${token}
          AND lease_until > statement_timestamp()
        FOR UPDATE
      )
      SELECT id FROM owned WHERE lease_until > clock_timestamp()
    )`;
  }

  return {
    async claim(leaseMs: number): Promise<Claim | null> {
      checkDuration(leaseMs);
      if (!hasSubscribers) return null;
      await sql`
        WITH expired AS (
          SELECT d.id FROM linchkit_native_event_deliveries d ${eligible}
            AND d.status = 'running' AND d.lease_until <= statement_timestamp()
            AND d.attempts >= d.max_attempts
          ORDER BY d.lease_until, d.id
          LIMIT 100
          FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE linchkit_native_event_deliveries
        SET status = 'failed', error = 'lease_expired', updated_at = clock_timestamp(),
            lease_until = NULL, lease_token = NULL
        WHERE id IN (SELECT id FROM expired)
      `;
      const [claimed] = await sql<Claim[]>`
        WITH candidate AS (
          SELECT d.id, e.id AS event_id, e.scope, e.namespace, e.entity, e.record_id, e.kind
          FROM linchkit_native_event_deliveries d ${eligible}
            AND d.attempts < d.max_attempts AND (
              (d.status = 'pending' AND d.available_at <= statement_timestamp()) OR
              (d.status = 'running' AND d.lease_until <= statement_timestamp())
            )
          ORDER BY d.available_at, e.created_at, d.id
          LIMIT 1
          FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE linchkit_native_event_deliveries d
        SET status = 'running', attempts = attempts + 1, error = NULL,
            lease_token = ${crypto.randomUUID()},
            lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
            updated_at = clock_timestamp()
        FROM candidate c
        WHERE d.id = c.id
        RETURNING d.subscriber_id AS "subscriberId", d.subscriber_version AS "subscriberVersion",
          d.attempts, d.lease_token AS token,
          jsonb_build_object('eventId', c.event_id, 'deliveryId', c.id, 'scope', c.scope,
            'namespace', c.namespace, 'entity', c.entity, 'recordId', c.record_id, 'kind', c.kind) AS event
      `;
      return claimed ?? null;
    },

    async renew(claim: Claim, leaseMs: number) {
      checkDuration(leaseMs);
      const rows = await sql`
        UPDATE linchkit_native_event_deliveries
        SET lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
            updated_at = clock_timestamp()
        WHERE id = ${activeLease(claim)}
        RETURNING id
      `;
      return rows.length > 0;
    },

    async complete(claim: Claim) {
      const rows = await sql`
        UPDATE linchkit_native_event_deliveries
        SET status = 'succeeded', lease_until = NULL, lease_token = NULL,
            updated_at = clock_timestamp()
        WHERE id = ${activeLease(claim)}
        RETURNING id
      `;
      return rows.length > 0;
    },

    async fail(claim: Claim, error: DeliveryFailure, retryDelayMs: number) {
      checkDuration(retryDelayMs);
      const rows = await sql`
        UPDATE linchkit_native_event_deliveries
        SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
            error = ${error}, available_at = clock_timestamp() + ${retryDelayMs} * interval '1 millisecond',
            lease_until = NULL, lease_token = NULL, updated_at = clock_timestamp()
        WHERE id = ${activeLease(claim)}
        RETURNING id
      `;
      return rows.length > 0;
    },
  };
}

function abortable(run: () => Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  return Promise.race([Promise.resolve().then(run), interrupted.promise]).finally(() => {
    signal.removeEventListener("abort", abort);
  });
}

export function createNativeEventTick(
  database: Database,
  {
    namespace,
    subscribers,
    shutdown,
    leaseMs = 15_000,
    timeoutMs = 120_000,
    retryBaseMs = 1_000,
  }: NativeEventBinding & {
    shutdown?: AbortSignal;
    leaseMs?: number;
    timeoutMs?: number;
    retryBaseMs?: number;
  },
) {
  [leaseMs, timeoutMs, retryBaseMs].forEach(checkDuration);
  const store = createEventDeliveryStore(database.client, { namespace, subscribers });
  const byTarget = new Map(
    subscribers.map((subscriber) => [
      JSON.stringify([subscriber.entity, subscriber.id, subscriber.version]),
      subscriber.handle.bind(subscriber),
    ]),
  );
  return async () => {
    if (shutdown?.aborted) return false;
    const claim = await store.claim(leaseMs);
    if (!claim) return false;
    const handle = byTarget.get(
      JSON.stringify([claim.event.entity, claim.subscriberId, claim.subscriberVersion]),
    );
    if (!handle) throw new Error("Claimed an unregistered native event subscriber");
    const leaseLost = new AbortController();
    const timedOut = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([leaseLost.signal, timedOut, ...(shutdown ? [shutdown] : [])]);
    let renewing = false;
    const heartbeat = setInterval(
      async () => {
        if (renewing || signal.aborted) return;
        renewing = true;
        try {
          if (!(await store.renew(claim, leaseMs))) leaseLost.abort();
        } catch {
          leaseLost.abort();
        } finally {
          renewing = false;
        }
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    );
    try {
      try {
        await abortable(() => handle(Object.freeze(claim.event), signal), signal);
        signal.throwIfAborted();
      } catch {
        if (!shutdown?.aborted && !leaseLost.signal.aborted) {
          await store.fail(
            claim,
            timedOut.aborted ? "timeout" : "handler_failed",
            Math.min(300_000, retryBaseMs * 2 ** (claim.attempts - 1)),
          );
        }
        return true;
      }
      await store.complete(claim);
      return true;
    } finally {
      clearInterval(heartbeat);
    }
  };
}
