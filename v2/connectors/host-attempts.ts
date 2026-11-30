import { createHash } from "node:crypto";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { type Actor, type IndustryPack, type Operation, type Report, validFields } from "../core";
import {
  type HostActionReceipt,
  isHostOperationName,
  isHostRequestKey,
} from "../host-attempt-receipt";
import type { Database } from "../storage/database";
import { hostActionAttempts as attempts } from "../storage/schema";
import {
  type CorrelatedHostRecordAction,
  type CorrelatedHostRequest,
  correlatedHostBinding,
  hostRecordReport,
  registerCorrelatedHostOperation,
} from "./actions";
import {
  checkedHostResult,
  checkedStoredResult,
  claimsVerification,
  correlatedPrefix,
  isRecordId,
  uncertain,
  undispatched,
} from "./host-results";

const sealed = { ...undispatched, retryClosed: true } as const;
const attemptKey = [
  attempts.scope,
  attempts.namespace,
  attempts.principal,
  attempts.operation,
  attempts.key,
];
type HostAttemptIdentity = Pick<
  typeof attempts.$inferSelect,
  "scope" | "namespace" | "principal" | "operation" | "key"
>;
type HostAttemptOwner = HostAttemptIdentity & { invokedBy: string };
type HostAttempt = typeof attempts.$inferSelect;

function retryClosed(result: unknown) {
  return (
    !!result && typeof result === "object" && "retryClosed" in result && result.retryClosed === true
  );
}

export function hostAttemptFingerprint(
  binding: string,
  version: string,
  payload: Readonly<Record<string, unknown>>,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding,
        version,
        Object.keys(payload)
          .sort()
          .map((name) => [name, payload[name]]),
      ]),
    )
    .digest("hex");
}

export const isCorrelatedHostOperation = (operation: Operation) =>
  !!correlatedHostBinding(operation);

export function expectedHostAttemptFingerprint(
  operation: Operation,
  version: string,
  payload: Readonly<Record<string, unknown>>,
) {
  const binding = operation.hostBinding;
  if (!binding) return undefined;
  const correlated = correlatedHostBinding(operation);
  if (!correlated) return hostAttemptFingerprint(binding, version, payload);
  const contract = JSON.stringify([correlated.namespace, binding]);
  const id = isRecordId(payload.id) ? payload.id : "contract";
  return `${correlatedPrefix}${hostAttemptFingerprint(contract, version, payload)}:${id}`;
}

function closedAttempt(identity: HostAttemptOwner) {
  return { ...identity, fingerprint: "closed", result: sealed, finishedAt: new Date() };
}

export async function closeUnclaimedHostAttempt(
  connection: Pick<Database["orm"], "insert">,
  identity: HostAttemptOwner,
) {
  const [closed] = await connection
    .insert(attempts)
    .values(closedAttempt(identity))
    .onConflictDoNothing({ target: attemptKey })
    .returning({ key: attempts.key });
  return !!closed;
}

export async function closeHostAttemptForTakeover(
  connection: Pick<Database["orm"], "insert" | "select">,
  identity: HostAttemptOwner,
  expectedFingerprint?: string,
): Promise<{ allowed: true; report?: Report } | { allowed: false }> {
  const [closed] = await connection
    .insert(attempts)
    .values(closedAttempt(identity))
    .onConflictDoUpdate({
      target: attemptKey,
      set: { result: sealed },
      setWhere: expectedFingerprint
        ? and(
            byClaim(identity, expectedFingerprint),
            eq(attempts.result, undispatched),
            expectedFingerprint.startsWith(correlatedPrefix)
              ? isNotNull(attempts.finishedAt)
              : undefined,
          )
        : sql`false`,
    })
    .returning({ key: attempts.key });
  if (closed) return { allowed: true };
  if (!expectedFingerprint) return { allowed: false };

  const [previous] = await connection
    .select({ result: attempts.result, finishedAt: attempts.finishedAt })
    .from(attempts)
    .where(byClaim(identity, expectedFingerprint))
    .limit(1);
  const report =
    previous?.finishedAt && checkedStoredResult({ ...previous, fingerprint: expectedFingerprint });
  return report && "record" in report && claimsVerification(report)
    ? { allowed: true, report }
    : { allowed: false };
}

function correlatedRequest(
  operation: Operation,
  actor: Actor,
  identity: HostAttemptIdentity,
  id: unknown,
) {
  const binding = correlatedHostBinding(operation);
  const adapter = binding?.forScope(actor.scope);
  if (!binding || !adapter || !actor.id || !actor.principalId || !actor.kind) return undefined;
  if (!isRecordId(id)) return undefined;
  const dispatchKey = createHash("sha256")
    .update(
      JSON.stringify([
        binding.namespace,
        operation.hostBinding,
        identity.scope,
        identity.namespace,
        identity.principal,
        identity.operation,
        identity.key,
      ]),
    )
    .digest("hex");
  const request: CorrelatedHostRequest = Object.freeze({ id, dispatchKey: `lk1_${dispatchKey}` });
  return {
    adapter,
    actor: { ...actor, id: actor.id, principalId: actor.principalId },
    request,
    summary: binding.summary,
  };
}

type Correlation = NonNullable<ReturnType<typeof correlatedRequest>>;

function provenResult(
  result: Awaited<ReturnType<CorrelatedHostRecordAction["status"]>>,
  { request, summary }: Correlation,
) {
  if (!result || (result.status !== "confirmed" && result.status !== "rejected")) return undefined;
  if (result.id !== request.id || result.dispatchKey !== request.dispatchKey) return undefined;
  if (result.status === "rejected") return { hostError: "host_rejected" } as const;
  if (typeof result.evidence === "string" && result.evidence.trim())
    return hostRecordReport(request.id, summary, result.evidence);
  return undefined;
}

async function reconcileAttempt(
  database: Database,
  attempt: HostAttempt,
  correlation: Correlation,
) {
  const stored = checkedStoredResult(attempt);
  if (!("hostError" in stored) || stored.hostError !== uncertain.hostError) return { attempt };
  let result: ReturnType<typeof provenResult>;
  try {
    const observation = await correlation.adapter.status(correlation.actor, correlation.request);
    if (observation?.status === "access_denied") return { attempt, accessDenied: true };
    result = provenResult(observation, correlation);
  } catch {
    return { attempt };
  }
  if (!result) return { attempt };
  const where = byClaim(attempt, attempt.fingerprint);
  const concurrentUnverified =
    attempt.result === null && !attempt.finishedAt ? eq(attempts.result, uncertain) : undefined;
  const [saved] = await database.orm
    .update(attempts)
    .set({ result, finishedAt: new Date() })
    .where(and(where, or(sameStoredResult(attempt), concurrentUnverified)))
    .returning();
  return { attempt: saved ?? (await findAttempt(database, where)) ?? attempt };
}

async function submitCorrelated(correlation: Correlation) {
  const result = await correlation.adapter.submit(correlation.actor, correlation.request);
  if (result?.status === "not_dispatched") return undispatched;
  if (result?.status === "access_denied") return { hostError: "host_access_denied" } as const;
  return provenResult(result, correlation) ?? uncertain;
}

export function withHostActionAttempts(
  op: Operation,
  database: Database,
  model: { namespace: string; version: string },
): Operation {
  const binding = op.hostBinding;
  if (!binding || !("execute" in op)) return op;

  const correlated = correlatedHostBinding(op);
  const wrapped: Operation = {
    ...op,
    inputSchema: {
      ...op.inputSchema,
      required: [...new Set([...op.inputSchema.required, "request_key"])],
      properties: {
        ...op.inputSchema.properties,
        request_key: { type: "string", title: "请求编号", minLength: 1 },
      },
    },
    async execute(actor, input) {
      const { request_key: key, ...payload } = input;
      if (!isHostRequestKey(key)) return { invalidInput: true };
      if (!actor.principalId || !actor.id || !actor.kind)
        return { hostError: "host_access_denied" };
      const identity = {
        scope: actor.scope,
        namespace: model.namespace,
        principal: actor.principalId,
        operation: op.name,
        key,
      };
      const correlation = correlated && correlatedRequest(op, actor, identity, payload.id);
      if (correlated && !correlation) {
        return !isRecordId(payload.id)
          ? { invalidInput: true }
          : { hostError: "host_access_denied" };
      }
      const fingerprint = expectedHostAttemptFingerprint(op, model.version, payload);
      if (!fingerprint) return { invalidInput: true };
      const where = byAttempt(identity);
      const [claim] = await database.orm
        .insert(attempts)
        .values({ ...identity, fingerprint, invokedBy: actor.id })
        .onConflictDoUpdate({
          target: attemptKey,
          // Only a proven pre-dispatch failure can be claimed again. PostgreSQL
          // rechecks this predicate after waiting for any concurrent claimant.
          set: { result: null, finishedAt: null },
          setWhere: and(
            eq(attempts.invokedBy, actor.id),
            eq(attempts.fingerprint, fingerprint),
            eq(attempts.result, undispatched),
            correlation ? isNotNull(attempts.finishedAt) : undefined,
          ),
        })
        .returning({ key: attempts.key });
      if (!claim) {
        const previous = await findAttempt(database, where);
        if (previous && previous.invokedBy !== actor.id) return { hostError: "host_access_denied" };
        if (retryClosed(previous?.result)) return { hostError: "host_access_denied" };
        if (previous && previous.fingerprint !== fingerprint) return { recordConflict: true };
        if (previous && correlation) {
          const reconciled = await reconcileAttempt(database, previous, correlation);
          if (reconciled.accessDenied) return { hostError: "host_access_denied" };
          return checkedStoredResult(reconciled.attempt, op.outputSchema);
        }
        return checkedHostResult(previous?.result, op.outputSchema);
      }

      // Commit the reservation before sending a write. A process that stops after
      // dispatch leaves a pending row that subsequent requests cannot replay.
      let result: ReturnType<typeof checkedHostResult>;
      try {
        result = checkedHostResult(
          await (correlation ? submitCorrelated(correlation) : op.execute(actor, payload)),
          op.outputSchema,
        );
      } catch {
        result = uncertain;
      }
      try {
        if (correlation) {
          const owned = byClaim({ ...identity, invokedBy: actor.id }, fingerprint);
          const [saved] = await database.orm
            .update(attempts)
            .set({ result, finishedAt: new Date() })
            .where(and(owned, pendingClaim()))
            .returning({
              result: attempts.result,
              fingerprint: attempts.fingerprint,
              finishedAt: attempts.finishedAt,
            });
          const latest = saved ?? (await findAttempt(database, owned));
          return latest ? checkedStoredResult(latest, op.outputSchema) : uncertain;
        }
        await database.orm.update(attempts).set({ result, finishedAt: new Date() }).where(where);
      } catch {
        return uncertain;
      }
      return result;
    },
  };
  if (correlated) registerCorrelatedHostOperation(wrapped, correlated);
  return wrapped;
}

function byAttempt(identity: HostAttemptIdentity) {
  return and(
    eq(attempts.scope, identity.scope),
    eq(attempts.namespace, identity.namespace),
    eq(attempts.principal, identity.principal),
    eq(attempts.operation, identity.operation),
    eq(attempts.key, identity.key),
  );
}

function byClaim(identity: HostAttemptOwner, fingerprint?: string) {
  return and(
    byAttempt(identity),
    eq(attempts.invokedBy, identity.invokedBy),
    fingerprint === undefined ? undefined : eq(attempts.fingerprint, fingerprint),
  );
}

const pendingClaim = () => and(isNull(attempts.result), isNull(attempts.finishedAt));

function sameStoredResult(attempt: HostAttempt) {
  return and(
    attempt.result === null
      ? or(isNull(attempts.result), sql`${attempts.result} = 'null'::jsonb`)
      : eq(attempts.result, attempt.result),
    attempt.finishedAt ? eq(attempts.finishedAt, attempt.finishedAt) : isNull(attempts.finishedAt),
  );
}

async function findAttempt(database: Database, where: ReturnType<typeof byClaim>) {
  const [attempt] = await database.orm.select().from(attempts).where(where).limit(1);
  return attempt;
}

export function createHostAttemptLookup(database: Database, pack: IndustryPack) {
  const operations = new Map(
    pack.operations.filter((item) => item.hostBinding).map((item) => [item.name, item]),
  );
  return async (
    actor: Actor,
    operation: string,
    key: string,
    expectedFingerprint?: string,
  ): Promise<{ receipt: HostActionReceipt; report?: Report } | null> => {
    if (!isHostOperationName(operation) || !isHostRequestKey(key)) return null;
    const action = operations.get(operation);
    if (
      !action ||
      !actor.grants.includes(operation) ||
      (actor.kind === "agent" && action.requiresHuman)
    )
      return null;
    const identity = hostAttemptOwner(pack, actor, operation, key);
    if (!identity) return null;
    const attempt = await findAttempt(database, byClaim(identity, expectedFingerprint));
    if (!attempt) return null;
    return describeAttempt(attempt);
  };
}

function hostAttemptOwner(pack: IndustryPack, actor: Actor, operation: string, key: string) {
  if (!actor.principalId || !actor.id || !actor.kind) return undefined;
  return {
    scope: actor.scope,
    namespace: pack.namespace ?? pack.name,
    principal: actor.principalId,
    invokedBy: actor.id,
    operation,
    key,
  };
}

export function createHostAttemptReconciler(database: Database, pack: IndustryPack) {
  const operations = new Map(
    pack.operations.filter(isCorrelatedHostOperation).map((op) => [op.name, op]),
  );
  return async (
    actor: Actor,
    operation: string,
    key: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<{ receipt: HostActionReceipt; report?: Report } | null> => {
    const op = operations.get(operation);
    if (
      !op ||
      !isHostRequestKey(key) ||
      !actor.grants.includes(operation) ||
      (actor.kind === "agent" && op.requiresHuman) ||
      !("execute" in op) ||
      Object.hasOwn(payload, "request_key") ||
      !validFields({ ...payload, request_key: key }, op.inputSchema)
    )
      return null;
    const identity = hostAttemptOwner(pack, actor, operation, key);
    if (!identity) return null;
    const correlation = correlatedRequest(op, actor, identity, payload.id);
    const fingerprint = expectedHostAttemptFingerprint(op, pack.version, payload);
    if (!correlation || !fingerprint) return null;
    const attempt = await findAttempt(database, byClaim(identity, fingerprint));
    if (!attempt) return null;
    return describeAttempt((await reconcileAttempt(database, attempt, correlation)).attempt);
  };
}

function describeAttempt(attempt: HostAttempt): { receipt: HostActionReceipt; report?: Report } {
  const result =
    attempt.result === null && !attempt.finishedAt ? null : checkedStoredResult(attempt);
  const error = result && "hostError" in result ? result.hostError : undefined;
  const report = result && "record" in result ? result : undefined;
  const verified = report && claimsVerification(report);
  const status = !result
    ? "pending"
    : error === "host_unavailable"
      ? "not_dispatched"
      : verified
        ? "verified"
        : error === "host_outcome_unverified" || "record" in result
          ? "unverified"
          : "rejected";
  return {
    receipt: {
      operation: attempt.operation,
      requestKey: attempt.key,
      status,
      startedAt: attempt.createdAt.toISOString(),
      finishedAt: attempt.finishedAt?.toISOString() ?? null,
      ...(error && { error }),
      ...(retryClosed(attempt.result) && { retryAllowed: false as const }),
    },
    ...(verified && report && { report }),
  };
}

export function createHostReceiptLookup(database: Database, pack: IndustryPack) {
  const lookup = createHostAttemptLookup(database, pack);
  return async (actor: Actor, operation: string, key: string) =>
    (await lookup(actor, operation, key))?.receipt ?? null;
}
