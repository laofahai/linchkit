import { NativeWriterFenced } from "./model-precondition";
import type { PackComposition } from "./module-composition";
import { type RecordPanel, visibleRecordPanels } from "./record-views";

export interface Actor {
  id?: string;
  principalId?: string;
  kind?: "session" | "agent";
  scope: string;
  grants: readonly string[];
}

export interface Finding {
  label: string;
  state: "present" | "missing" | "unknown" | "not_required" | "observed";
  evidence: string;
}

export interface Review {
  proposal: string;
  change: string;
  status: "pending" | "approved" | "rejected";
  source: string;
  metrics: { label: string; value: string }[];
  appliedEvidence?: string;
  verification: string;
}

export interface RelationDefinition {
  from: string;
  field: string;
  to: string;
  labelField: string;
  title: string;
}

export type RelationResult = { field: string; title: string } & (
  | { status: "available"; reader: string; id: number; label: string }
  | { status: "unset" | "unavailable" | "unreachable" }
);

export interface Report {
  creationDifferences?: { field: string; title: string; before: ActionValue; now: ActionValue }[];
  relations?: RelationResult[];
  record: string;
  summary: string;
  findings: Finding[];
  review?: Review;
  output?: JsonValue;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type ActionValue = string | number | boolean;
export interface InputField {
  "x-value-labels"?: Readonly<Record<string, string>>;
  type: "string" | "number" | "integer" | "boolean";
  title: string;
  minLength?: number;
  minimum?: number;
}
export interface ActionSchema {
  type: "object";
  properties: Record<string, InputField>;
  required: readonly string[];
  additionalProperties: false;
}

export interface EntityActionView {
  relations?: readonly RelationDefinition[];
  recordPanels?: readonly RecordPanel[];
  name: string;
  title: string;
  source: "native" | "host";
  role: "create" | "read" | "edit" | "transition" | "host_action";
  states?: readonly string[];
  when?: { field: string; equals: ActionValue };
  stateField?: string;
  from?: string;
  to?: string;
}

interface OperationMetadata {
  entityView?: EntityActionView;
  flowView?: { name: string; title: string; role: "start" | "advance" | "read" | "takeover" };
  hostBinding?: string;
  name: string;
  title: string;
  description: string;
  requiresHuman?: boolean;
  outputSchema?: ActionSchema;
  projectForActor?: (
    actor: Actor,
  ) => { inputSchema: ActionSchema; outputSchema: ActionSchema } | null;
}
type ActionResult = Promise<
  | Report
  | { invalidInput: true }
  | { recordStale: true }
  | { invalidTransition: true }
  | { hostError: HostActionError }
  | { conflict: true }
  | { invalidOutput: true }
  | { recordConflict: true }
  | null
>;
export type HostActionError =
  | "host_access_denied"
  | "host_rejected"
  | "host_outcome_unverified"
  | "host_unavailable";
export function isHostActionError(value: unknown): value is HostActionError {
  return (
    value === "host_access_denied" ||
    value === "host_rejected" ||
    value === "host_outcome_unverified" ||
    value === "host_unavailable"
  );
}
export type Operation = OperationMetadata &
  (
    | {
        input: { name: string; label: string };
        inspect(actor: Actor, record: string): ActionResult;
      }
    | {
        inputSchema: ActionSchema;
        execute(actor: Actor, input: Record<string, ActionValue>): ActionResult;
      }
  );

export interface IntegerConfiguration {
  resource: string;
  title: string;
  initial: number;
  minimum: number;
  maximum: number;
}

export interface WorkflowReminder {
  entity: string;
  state: string;
  resource: string;
}

export interface IndustryPack {
  namespace?: string;
  composition?: PackComposition;
  policyGrants?: readonly string[];
  configuration?: readonly IntegerConfiguration[];
  reminders?: readonly WorkflowReminder[];
  name: string;
  version: string;
  operations: readonly Operation[];
}

// Only compiler-generated readers can be opened by following a record link.
const entityReaders = new WeakSet<Operation>();
export function registerEntityReader(reader: Operation) {
  entityReaders.add(reader);
}

export function createRuntime(pack: IndustryPack, actor: Actor) {
  if (new Set(pack.operations.map((op) => op.name)).size !== pack.operations.length) {
    throw new Error("Duplicate operation name");
  }
  const available = pack.operations.flatMap((operation) => {
    if (
      !actor.grants.includes(operation.name) ||
      (operation.requiresHuman && actor.kind === "agent")
    )
      return [];
    const schemas = operation.projectForActor
      ? operation.projectForActor(actor)
      : { inputSchema: schemaFor(operation), outputSchema: operation.outputSchema };
    if (!schemas) return [];
    let entityView = operation.entityView;
    if (entityView?.recordPanels) {
      const { recordPanels, ...view } = entityView;
      const visible = visibleRecordPanels(recordPanels, schemas.outputSchema?.properties ?? {});
      entityView = visible.length ? { ...view, recordPanels: visible } : view;
    }
    return [{ operation, ...schemas, entityView }];
  });
  const catalog = available.map(({ operation, inputSchema, outputSchema, entityView }) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    inputSchema,
    ...((entityView || operation.hostBinding || operation.flowView) && {
      _meta: {
        ...(entityView && { "linchkit/entity": entityView }),
        ...(operation.hostBinding && { "linchkit/host-write": true }),
        ...(operation.flowView && { "linchkit/flow": operation.flowView }),
      },
    }),
    ...(entityReaders.has(operation) && { annotations: { readOnlyHint: true } }),
    ...(outputSchema && { outputSchema }),
  }));
  return {
    catalog,
    version: pack.version,
    name: pack.name,
    async invoke(name: string, args: unknown) {
      const target = available.find(({ operation }) => operation.name === name);
      if (!target) return { ok: false as const, error: "operation_unavailable" };
      const { operation: op, inputSchema, outputSchema } = target;
      if (!validFields(args, inputSchema)) {
        return { ok: false as const, error: "invalid_input" };
      }
      let report: unknown;
      try {
        report =
          "execute" in op
            ? await op.execute(actor, args)
            : await op.inspect(actor, String(args[op.input.name]).trim());
      } catch (error) {
        if (error instanceof NativeWriterFenced)
          return { ok: false as const, error: "model_changed" };
        throw error;
      }
      if (report === null) return { ok: false as const, error: "record_unavailable" };
      if (!isPlainRecord(report)) return { ok: false as const, error: "invalid_output" };
      if ("hostError" in report) {
        const error = report.hostError;
        if (isHostActionError(error)) return { ok: false as const, error };
        return { ok: false as const, error: "invalid_output" };
      }
      if (report.invalidInput === true) return { ok: false as const, error: "invalid_input" };
      if (report.recordStale === true) return { ok: false as const, error: "record_stale" };
      if (report.invalidTransition === true)
        return { ok: false as const, error: "invalid_transition" };
      if (report.recordConflict === true) return { ok: false as const, error: "record_conflict" };
      if (report.conflict === true) return { ok: false as const, error: "decision_conflict" };
      if ("invalidOutput" in report || !isActionReport(report, outputSchema)) {
        return { ok: false as const, error: "invalid_output" };
      }
      return { ok: true as const, modelVersion: pack.version, report };
    },
  };
}

export type Runtime = ReturnType<typeof createRuntime>;

export function schemaFor(operation: Operation): ActionSchema {
  if ("inputSchema" in operation) return operation.inputSchema;
  const { name, label } = operation.input;
  return {
    type: "object",
    properties: { [name]: { type: "string", title: label, minLength: 1 } },
    required: [name],
    additionalProperties: false,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasStrings(value: Record<string, unknown>, ...names: string[]) {
  return names.every((name) => Object.hasOwn(value, name) && typeof value[name] === "string");
}

function isActionValue(value: unknown): value is ActionValue {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

// Shared subobjects are serializable. Only an edge back into the current path is a cycle.
function isJsonValue(
  value: unknown,
  allowOmittedProperties = false,
  ancestors = new Set<object>(),
): boolean {
  if (value === null || isActionValue(value)) return true;
  if ((!Array.isArray(value) && !isPlainRecord(value)) || ancestors.has(value)) return false;
  ancestors.add(value);
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    if (item === undefined && allowOmittedProperties && !Array.isArray(value)) continue;
    if (!isJsonValue(item, allowOmittedProperties, ancestors)) return false;
  }
  ancestors.delete(value);
  return true;
}

function everyRecord(value: unknown, check: (item: Record<string, unknown>) => boolean) {
  if (!Array.isArray(value)) return false;
  for (const item of value) if (!isPlainRecord(item) || !check(item)) return false;
  return true;
}

function isReview(value: unknown) {
  return (
    isPlainRecord(value) &&
    hasStrings(value, "proposal", "change", "source", "verification") &&
    (value.status === "pending" || value.status === "approved" || value.status === "rejected") &&
    (value.appliedEvidence === undefined || typeof value.appliedEvidence === "string") &&
    everyRecord(value.metrics, (m) => hasStrings(m, "label", "value"))
  );
}

function isRelation(value: Record<string, unknown>) {
  if (!hasStrings(value, "field", "title")) return false;
  if (value.status === "available")
    return (
      hasStrings(value, "reader", "label") &&
      typeof value.id === "number" &&
      Number.isFinite(value.id)
    );
  return (
    value.status === "unset" || value.status === "unavailable" || value.status === "unreachable"
  );
}

const findingStates = new Set<unknown>([
  "present",
  "missing",
  "unknown",
  "not_required",
  "observed",
]);

export function isActionReport(value: unknown, outputSchema?: ActionSchema): value is Report {
  if (!isPlainRecord(value) || !hasStrings(value, "record", "summary")) return false;
  return (
    everyRecord(
      value.findings,
      (f) => hasStrings(f, "label", "evidence") && findingStates.has(f.state),
    ) &&
    (value.review === undefined || isReview(value.review)) &&
    (value.relations === undefined || everyRecord(value.relations, isRelation)) &&
    (value.creationDifferences === undefined ||
      everyRecord(
        value.creationDifferences,
        (d) => hasStrings(d, "field", "title") && isActionValue(d.before) && isActionValue(d.now),
      )) &&
    (outputSchema
      ? validFields(value.output, outputSchema)
      : value.output === undefined || isJsonValue(value.output)) &&
    // Reports can carry extension metadata. It must survive the same JSON transport.
    isJsonValue(value, true)
  );
}

export function validFields(
  input: unknown,
  schema: ActionSchema,
): input is Record<string, ActionValue> {
  if (!isPlainRecord(input)) return false;
  return (
    schema.required.every((name) => Object.hasOwn(input, name)) &&
    Object.entries(input).every(([name, value]) => {
      const field = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined;
      switch (field?.type) {
        case "string":
          return typeof value === "string" && value.trim().length >= (field.minLength ?? 0);
        case "number":
        case "integer":
          return (
            typeof value === "number" &&
            (field.type === "number" ? Number.isFinite(value) : Number.isSafeInteger(value)) &&
            (field.minimum === undefined || value >= field.minimum)
          );
        case "boolean":
          return typeof value === "boolean";
        default:
          return false;
      }
    })
  );
}
