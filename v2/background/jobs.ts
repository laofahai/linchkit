import { context, propagation } from "@opentelemetry/api";
import type postgres from "postgres";
import {
  type InvestigationRequest,
  type InvestigationResult,
  parseInvestigationRequest,
} from "./investigation";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type JobFailure =
  | "lease_expired"
  | "timeout"
  | "source_unavailable"
  | "invalid_evidence"
  | "invalid_agent_result"
  | "execution_failed";

export interface Job {
  id: string;
  organization: string;
  key: string;
  request: InvestigationRequest;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  result: InvestigationResult | null;
  error: JobFailure | null;
  availableAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ClaimedJob extends Job {
  token: string;
  traceContext: Record<string, string> | null;
}

export class JobKeyConflict extends Error {
  constructor() {
    super("This job key was already used for a different investigation.");
  }
}

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validIdentifier = (value: string) => value.trim() !== "" && value.length <= 200;
const expiredJobSweepLimit = 100;

function checkDuration(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86_400_000) {
    throw new Error("Invalid job duration");
  }
}

export function createJobStore(sql: postgres.Sql) {
  const publicFields = sql`id, organization, key, request, status, attempts,
    max_attempts AS "maxAttempts", result, error, available_at AS "availableAt",
    created_at AS "createdAt", updated_at AS "updatedAt"`;

  function activeLease(id: string, token: string) {
    // Evaluate expiry after acquiring the row lock. A settlement can wait while a lease lapses.
    return sql`(
      WITH owned AS MATERIALIZED (
        SELECT id, lease_until FROM v2_investigation_jobs
        WHERE id = ${id} AND status = 'running' AND lease_token = ${token}
          AND lease_until > statement_timestamp()
        FOR UPDATE
      )
      SELECT id FROM owned WHERE lease_until > clock_timestamp()
    )`;
  }

  async function enqueue(input: {
    organization: string;
    key: string;
    request: InvestigationRequest;
    maxAttempts?: number;
  }): Promise<Job> {
    const { organization, key, maxAttempts = 3 } = input;
    if (
      !validIdentifier(organization) ||
      !validIdentifier(key) ||
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 10
    ) {
      throw new Error("Invalid job submission");
    }
    const request = JSON.stringify(parseInvestigationRequest(input.request));
    const traceContext: Record<string, string> = {};
    propagation.inject(context.active(), traceContext);
    const [inserted] = await sql<Job[]>`
      INSERT INTO v2_investigation_jobs (id, organization, key, request, max_attempts, trace_context)
      VALUES (${crypto.randomUUID()}, ${organization}, ${key}, ${request}::jsonb, ${maxAttempts},
              ${JSON.stringify(traceContext)}::jsonb)
      ON CONFLICT (organization, key) DO NOTHING
      RETURNING ${publicFields}
    `;
    if (inserted) return inserted;

    const [existing] = await sql<Job[]>`
      SELECT ${publicFields} FROM v2_investigation_jobs
      WHERE organization = ${organization} AND key = ${key}
        AND request = ${request}::jsonb AND max_attempts = ${maxAttempts}
    `;
    if (!existing) throw new JobKeyConflict();
    return existing;
  }

  async function get(organization: string, id: string): Promise<Job | null> {
    if (!uuidPattern.test(id)) return null;
    const [job] = await sql<Job[]>`
      SELECT ${publicFields} FROM v2_investigation_jobs
      WHERE organization = ${organization} AND id = ${id}
    `;
    return job ?? null;
  }

  async function claim(
    worker: string,
    leaseMs: number,
    sources?: readonly string[],
  ): Promise<ClaimedJob | null> {
    if (!validIdentifier(worker)) throw new Error("Invalid worker identifier");
    checkDuration(leaseMs);
    // Match before locking so an incompatible worker cannot consume a retry.
    const eligibleSource =
      sources === undefined
        ? sql``
        : sql`AND (request->>'source') = ANY(${sql.array([...sources])}::text[])`;
    // Retire final attempts without making another job's claim wait on their locks.
    await sql`
      WITH expired AS (
        SELECT id FROM v2_investigation_jobs
        WHERE status = 'running' AND lease_until <= statement_timestamp()
          AND attempts >= max_attempts
        ORDER BY lease_until, id
        LIMIT ${expiredJobSweepLimit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE v2_investigation_jobs
      SET status = 'failed', error = 'lease_expired', updated_at = clock_timestamp(),
          lease_token = NULL, lease_until = NULL, worker = NULL
      WHERE id IN (SELECT id FROM expired)
    `;
    const [job] = await sql<ClaimedJob[]>`
      WITH candidate AS (
        SELECT id FROM v2_investigation_jobs
        WHERE attempts < max_attempts AND (
          (status = 'queued' AND available_at <= now()) OR
          (status = 'running' AND lease_until <= now())
        )
        ${eligibleSource}
        ORDER BY available_at, created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE v2_investigation_jobs
      SET status = 'running', worker = ${worker}, attempts = attempts + 1, error = NULL,
          lease_token = ${crypto.randomUUID()},
          lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
          updated_at = clock_timestamp()
      WHERE id = (SELECT id FROM candidate)
      RETURNING ${publicFields}, lease_token AS token, trace_context AS "traceContext"
    `;
    return job ?? null;
  }

  async function renew(id: string, token: string, leaseMs: number): Promise<boolean> {
    checkDuration(leaseMs);
    const rows = await sql`
      UPDATE v2_investigation_jobs
      SET lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
          updated_at = clock_timestamp()
      WHERE id = ${activeLease(id, token)}
      RETURNING id
    `;
    return rows.length > 0;
  }

  async function complete(
    id: string,
    token: string,
    result: InvestigationResult,
  ): Promise<boolean> {
    const rows = await sql`
      UPDATE v2_investigation_jobs
      SET status = 'succeeded', result = ${JSON.stringify(result)}::jsonb, updated_at = clock_timestamp(),
          lease_token = NULL, lease_until = NULL, worker = NULL
      WHERE id = ${activeLease(id, token)}
      RETURNING id
    `;
    return rows.length > 0;
  }

  async function fail(
    id: string,
    token: string,
    error: JobFailure,
    retryDelayMs: number,
  ): Promise<boolean> {
    checkDuration(retryDelayMs);
    const rows = await sql`
      UPDATE v2_investigation_jobs
      SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
          error = ${error}, available_at = clock_timestamp() + ${retryDelayMs} * interval '1 millisecond',
          lease_token = NULL, lease_until = NULL, worker = NULL, updated_at = clock_timestamp()
      WHERE id = ${activeLease(id, token)}
      RETURNING id
    `;
    return rows.length > 0;
  }

  async function cancel(organization: string, id: string): Promise<Job | null> {
    if (!uuidPattern.test(id)) return null;
    const [job] = await sql<Job[]>`
      UPDATE v2_investigation_jobs
      SET status = 'cancelled', error = NULL, updated_at = now(),
          lease_token = NULL, lease_until = NULL, worker = NULL
      WHERE organization = ${organization} AND id = ${id} AND status IN ('queued', 'running')
      RETURNING ${publicFields}
    `;
    return job ?? (await get(organization, id));
  }

  async function recent(organization: string) {
    return sql<
      {
        id: string;
        question: string;
        status: JobStatus;
        createdAt: Date;
        source: string;
        windowFrom: string;
        windowTo: string;
        evidenceCount: number;
      }[]
    >`
      SELECT id, request->>'question' AS question, status, created_at AS "createdAt",
        request->>'source' AS source, request->'query'->>'from' AS "windowFrom",
        request->'query'->>'to' AS "windowTo",
        coalesce(jsonb_array_length(result->'evidence'), 0) AS "evidenceCount"
      FROM v2_investigation_jobs WHERE organization = ${organization}
      ORDER BY created_at DESC, id DESC LIMIT 25
    `;
  }
  return { enqueue, get, recent, claim, renew, complete, fail, cancel };
}

export type JobStore = ReturnType<typeof createJobStore>;
