import type { ActionValue, Actor, HostActionError, Operation, Report } from "../core";
import type { PackEnvironment } from "../installed";

type HostActor = Actor & { id: string; principalId: string };

/** Use host_unavailable only when no write was dispatched. An ambiguous outcome must be unverified. */
export type HostRecordAction = (
  actor: HostActor,
  id: number,
) => Promise<{ evidence: string } | { hostError: HostActionError }>;

export interface CorrelatedHostRequest {
  readonly id: number;
  readonly dispatchKey: string;
}

export type CorrelatedHostStatus =
  | { status: "pending" | "unknown" | "access_denied" }
  | ({ status: "confirmed"; evidence: string } & CorrelatedHostRequest)
  // A terminal rejection proves this request never applied its business effect.
  | ({ status: "rejected" } & CorrelatedHostRequest);

export interface CorrelatedHostRecordAction {
  /** Stable and unique to this installation and upstream authorization boundary. */
  readonly namespace: string;
  /** The host must deduplicate this key. Return not_dispatched or access_denied only before sending. */
  submit(
    actor: HostActor,
    request: CorrelatedHostRequest,
  ): Promise<CorrelatedHostStatus | { status: "not_dispatched" }>;
  /** Authorize the current principal and look up by key, including when the submit response was lost. */
  status(actor: HostActor, request: CorrelatedHostRequest): Promise<CorrelatedHostStatus>;
}

export interface CorrelatedHostBinding {
  namespace: string;
  summary: string;
  forScope(scope: string): CorrelatedHostRecordAction | undefined;
}

const correlatedOperations = new WeakMap<Operation, CorrelatedHostBinding>();

export const correlatedHostBinding = (operation: Operation) => correlatedOperations.get(operation);

export const registerCorrelatedHostOperation = (op: Operation, binding: CorrelatedHostBinding) =>
  correlatedOperations.set(op, binding);

export function validCorrelatedHostActions(actions: unknown) {
  return (
    !!actions &&
    typeof actions === "object" &&
    !Array.isArray(actions) &&
    Object.entries(actions).every(
      ([name, action]) =>
        /^[a-z][a-z0-9_]{0,63}$/.test(name) &&
        action &&
        typeof action === "object" &&
        typeof action.namespace === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(action.namespace) &&
        typeof action.submit === "function" &&
        typeof action.status === "function",
    )
  );
}

type RecordOperationOptions = {
  binding: string;
  entity?: { name: string; title: string; when?: { field: string; equals: ActionValue } };
  name: string;
  title: string;
  description: string;
  verifiedSummary?: string;
  requiresHuman?: boolean;
};

type HostExecute = Extract<Operation, { execute: unknown }>["execute"];

function hostRecordOperation(options: RecordOperationOptions, execute: HostExecute): Operation {
  const { name, title, description, requiresHuman } = options;
  if (
    options.entity &&
    (!/^[a-z][a-z0-9_]{0,55}$/.test(options.entity.name) || !options.entity.title?.trim())
  )
    throw new Error("Invalid host action entity");
  const when = options.entity?.when;
  if (
    when !== undefined &&
    (!when ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(when.field) ||
      (typeof when.equals !== "string" &&
        typeof when.equals !== "boolean" &&
        !Number.isFinite(when.equals)))
  ) {
    throw new Error("Invalid host action display condition");
  }
  const idField = { type: "integer" as const, title: "宿主记录 ID", minimum: 1 };
  return {
    name,
    title,
    description,
    requiresHuman,
    hostBinding: options.binding,
    ...(options.entity && {
      entityView: { ...options.entity, source: "host", role: "host_action" },
    }),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: idField },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "verified"],
      properties: {
        id: idField,
        verified: { type: "boolean", title: "宿主已核实" },
      },
    },
    execute,
  };
}

export function hostRecordReport(id: number, summary: string, evidence: string): Report {
  return {
    record: String(id),
    summary,
    findings: [{ label: "宿主回读", state: "observed", evidence }],
    output: { id, verified: true },
  };
}

export function createHostRecordAction(
  options: RecordOperationOptions & { environment: Pick<PackEnvironment, "hostAction"> },
): Operation {
  const forScope = options.environment.hostAction(options.binding);
  if (!forScope) throw new Error(`Missing configured host action: ${options.binding}`);
  return hostRecordOperation(options, async (actor, input) => {
    const action = forScope(actor.scope);
    if (!action || !actor.id || !actor.principalId || !actor.kind)
      return { hostError: "host_access_denied" };
    if (typeof input.id !== "number") return null;
    let result: Awaited<ReturnType<HostRecordAction>>;
    try {
      result = await action({ ...actor, id: actor.id, principalId: actor.principalId }, input.id);
    } catch {
      // A third-party connector may have dispatched the write before throwing.
      return { hostError: "host_outcome_unverified" };
    }
    if (!result || typeof result !== "object") return { hostError: "host_outcome_unverified" };
    if ("hostError" in result) return result;
    if (typeof result.evidence !== "string" || !result.evidence.trim())
      return { hostError: "host_outcome_unverified" };
    return hostRecordReport(input.id, options.verifiedSummary ?? options.title, result.evidence);
  });
}

export function createCorrelatedHostRecordAction(
  options: RecordOperationOptions & { environment: Pick<PackEnvironment, "correlatedHostAction"> },
): Operation {
  const target = options.environment.correlatedHostAction?.(options.binding);
  if (!target) throw new Error(`Missing configured correlated host action: ${options.binding}`);
  // The installed wrapper supplies the persisted attempt identity before dispatch.
  const operation = hostRecordOperation(options, async () => ({ hostError: "host_access_denied" }));
  registerCorrelatedHostOperation(operation, {
    ...target,
    summary: options.verifiedSummary ?? options.title,
  });
  return operation;
}
