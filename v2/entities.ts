import type { HostField, HostReader } from "./connectors/host";
import {
  type ActionSchema,
  type ActionValue,
  type Actor,
  type InputField,
  type Operation,
  type RelationResult,
  registerEntityReader,
  validFields,
} from "./core";
import { type EntityWorkflow, validateWorkflow } from "./entity-workflow";
import { nativeMutation, prepareNativeCreate, withoutMutation } from "./native-mutations";
import {
  type NativeRecordPolicy,
  nativeOwnerField,
  nativeReadSchema,
  nativeRowAccess,
  nativeRowAllowed,
  validateNativePolicy,
  withNativePolicy,
} from "./record-policy";
import { type RecordRule, recordRulesAllow } from "./record-rules";
import { nativeStateValue } from "./record-state";
import { type BoundRelation, resolveRelations } from "./relations";
import type { createRecordStore } from "./storage/records";

export type { EntityWorkflow } from "./entity-workflow";

export interface EntityDefinition {
  workflow?: EntityWorkflow;
  policy?: NativeRecordPolicy;
  name: string;
  title: string;
  fields: Record<string, InputField & { required?: boolean }>;
  source: { kind: "native" } | { kind: "host"; mapping: Record<string, string> };
}

interface EntityEnvironment {
  relations?: ReadonlyMap<string, BoundRelation[]>;
  rules?: ReadonlyMap<string, readonly RecordRule[]>;
  namespace: string;
  hostFields?: ReadonlyMap<string, HostField>;
  records: ReturnType<typeof createRecordStore>;
  hostFor(scope: string): HostReader | undefined;
}

const entityFieldOptions = new Set(["required", "type", "title", "minLength", "minimum"]);
const reserved = new Set([
  "id",
  "request_key",
  "tenant_id",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
  "_version",
  nativeOwnerField,
]);

function schema(properties: Record<string, InputField>, required: string[]): ActionSchema {
  return { type: "object", additionalProperties: false, properties, required };
}

const nativeCollections = new WeakMap<
  Operation,
  {
    model: string;
    policy?: NativeRecordPolicy;
    initialState?: { field: string; initial: string };
  }
>();
const inputRelations = new WeakMap<Operation, readonly BoundRelation[]>();
export function nativeInputRelations(operation: Operation) {
  return inputRelations.get(operation);
}
export function nativeCollection(operation: Operation) {
  return nativeCollections.get(operation);
}
export function nativeCollectionModel(operation: Operation) {
  return nativeCollection(operation)?.model;
}
export function nativeCollectionAccess(operation: Operation, actor: Actor) {
  return nativeRowAccess(nativeCollections.get(operation)?.policy, actor);
}

export function entityOperations(entity: EntityDefinition, env: EntityEnvironment): Operation[] {
  if (
    !entity ||
    typeof entity.name !== "string" ||
    !/^[a-z][a-z0-9_]{0,55}$/.test(entity.name) ||
    !entity.title?.trim() ||
    !entity.fields ||
    typeof entity.fields !== "object" ||
    Array.isArray(entity.fields) ||
    !["native", "host"].includes(entity.source?.kind)
  ) {
    throw new Error("Invalid entity definition");
  }
  const fields = Object.entries(entity.fields);
  if (
    !fields.length ||
    fields.some(
      ([name, field]) =>
        reserved.has(name) ||
        !field ||
        typeof field !== "object" ||
        Object.keys(field).some((key) => !entityFieldOptions.has(key)) ||
        (field.minLength !== undefined && field.type !== "string") ||
        (field.required !== undefined && typeof field.required !== "boolean"),
    )
  ) {
    throw new Error("Invalid or reserved entity field");
  }
  validateWorkflow(entity, reserved);
  const { name, title, source, workflow } = entity;
  if (
    source.kind === "host" &&
    (!source.mapping ||
      typeof source.mapping !== "object" ||
      Array.isArray(source.mapping) ||
      Object.keys(source.mapping).length !== fields.length ||
      fields.some(
        ([name]) =>
          !Object.hasOwn(source.mapping, name) ||
          typeof source.mapping[name] !== "string" ||
          !source.mapping[name]?.trim(),
      ))
  ) {
    throw new Error("Host mapping must name an upstream field for every entity field");
  }

  const unsetFalse = new Set<string>();
  if (source.kind === "host") {
    if (!env.hostFields) throw new Error("Host entities require a configured host");
    for (const [key, field] of fields) {
      const mapped = source.mapping[key];
      const upstream = mapped && env.hostFields.get(mapped);
      if (!upstream) throw new Error(`Missing host field for ${name}.${key}`);
      const valueType = upstream.valueType ?? upstream.type;
      if (valueType !== field.type && !(valueType === "integer" && field.type === "number")) {
        throw new Error(`Incompatible host field type for ${name}.${key}`);
      }
      if (upstream.unsetValue === false) unsetFalse.add(key);
    }
  }

  const id: InputField =
    source.kind === "host"
      ? { type: "integer", title: "ID", minimum: 1 }
      : { type: "string", title: "ID", minLength: 1 };
  const properties = Object.fromEntries(
    fields.map(([key, { required: _required, ...field }]) => [key, field]),
  );
  const required = fields.filter(([, field]) => field.required).map(([key]) => key);
  const relations = env.relations?.get(name) ?? [];
  const policy = validateNativePolicy(entity, relations.length > 0);
  const rules = env.rules?.get(name);
  const refFields = new Set(relations.map((r) => r.field));
  const outputSchema = schema({ id, ...properties }, [
    "id",
    ...required.filter((k) => !refFields.has(k)),
  ]);
  for (const relation of relations) {
    outputSchema.properties[`${relation.field}_label`] = { type: "string", title: relation.title };
  }
  if (workflow) {
    outputSchema.properties[workflow.field] = {
      type: "string",
      title: workflow.title,
      ...(workflow.stateLabels && { "x-value-labels": workflow.stateLabels }),
    };
    outputSchema.required = [...outputSchema.required, workflow.field];
  }
  const revisionField: InputField = { type: "integer", title: "记录版本", minimum: 0 };
  if (workflow?.edit) {
    outputSchema.properties.revision = revisionField;
    outputSchema.required = [...outputSchema.required, "revision"];
  }
  const model = JSON.stringify([env.namespace, name]);
  const resolveLinks = async (actor: Actor, row: Record<string, unknown>) =>
    relations.length ? resolveRelations(relations, row, actor, env.hostFor(actor.scope)) : [];

  async function project(
    actor: Actor,
    id: ActionValue,
    row: Record<string, unknown>,
    resolved?: RelationResult[],
  ) {
    const projection = nativeReadSchema(policy, actor, outputSchema);
    const output: Record<string, unknown> = { id };
    for (const [key] of fields) {
      if (refFields.has(key) || !Object.hasOwn(projection.properties, key)) continue;
      const upstream = source.kind === "native" ? key : source.mapping[key];
      if (!upstream || !Object.hasOwn(row, upstream)) continue;
      const value = row[upstream];
      if (value != null && !(unsetFalse.has(key) && value === false)) output[key] = value;
    }
    if (workflow?.edit) output.revision = row._edit_revision ?? 0;
    if (workflow) {
      const state = nativeStateValue(row, workflow);
      if (typeof state !== "string" || !workflow.states.includes(state))
        return { invalidOutput: true as const };
      output[workflow.field] = state;
    }
    const links = resolved ?? (await resolveLinks(actor, row));
    for (const link of links) {
      if (link.status !== "available") continue;
      output[link.field] = link.id;
      output[`${link.field}_label`] = link.label;
    }
    if (!validFields(output, projection)) return { invalidOutput: true as const };
    return {
      record: String(id),
      summary: title,
      findings: [],
      output,
      ...(links.length && { relations: links }),
    };
  }

  const view = {
    name,
    title,
    source: source.kind,
    ...(relations.length && { relations: relations.map(({ hostField: _hostField, ...r }) => r) }),
    ...(workflow && { stateField: workflow.field }),
  };
  const read = withNativePolicy(policy, {
    entityView: { ...view, role: "read" },
    name: `read_${name}`,
    title: `读取${title}`,
    description: `按 ID 读取${title}。`,
    inputSchema: schema({ id }, ["id"]),
    outputSchema,
    async execute(actor, input) {
      if (source.kind === "host") {
        if (typeof input.id !== "number") return null;
        const host = env.hostFor(actor.scope);
        if (!host) return null;
        try {
          const row = host.readFor
            ? await host.readFor(actor, input.id)
            : await host.read(input.id);
          return row ? project(actor, input.id, row) : null;
        } catch {
          return { hostError: "host_unavailable" };
        }
      }
      if (typeof input.id !== "string") return null;
      const row = await env.records.read({
        scope: actor.scope,
        model,
        id: input.id,
        access: nativeRowAccess(policy, actor),
      });
      if (!row) return null;
      const report = await project(actor, row.id, row.values);
      if (
        !("output" in report) ||
        !report.output ||
        !row.creationValues ||
        row.creationValues._baseline_unknown === true
      )
        return report;
      const differences = [];
      for (const [field, definition] of fields) {
        if (
          refFields.has(field) ||
          !Object.hasOwn(row.creationValues, field) ||
          !Object.hasOwn(report.output, field)
        )
          continue;
        const before = row.creationValues[field];
        const now = report.output[field];
        if (
          before !== undefined &&
          now !== undefined &&
          before !== now &&
          validFields({ [field]: before }, schema({ [field]: definition }, [field]))
        ) {
          differences.push({ field, title: definition.title, before, now });
        }
      }
      return differences.length ? { ...report, creationDifferences: differences } : report;
    },
  } satisfies Operation);
  registerEntityReader(read);
  if (source.kind === "host") return [read];
  nativeCollections.set(read, {
    model,
    policy,
    initialState: workflow && { field: workflow.field, initial: workflow.initial },
  });

  const create = nativeMutation(
    withNativePolicy(policy, {
      entityView: { ...view, role: "create" },
      name: `create_${name}`,
      title: `创建${title}`,
      description: `创建${title}并返回记录 ID。`,
      inputSchema: schema(
        {
          ...properties,
          request_key: { type: "string", title: "请求标识（同一请求重试时复用）", minLength: 1 },
        },
        required,
      ),
      outputSchema,
    }),
    env.records,
    prepareNativeCreate({
      model,
      reader: read.name,
      initialState: workflow ? { field: workflow.field, value: workflow.initial } : undefined,
      policy,
      rules,
      relations,
      resolveLinks,
      project,
    }),
    !!relations.length,
  );
  if (relations.length) inputRelations.set(create, relations);
  if (!workflow) return [create, read];
  const edits: Operation[] = [];
  if (workflow.edit) {
    const spec = workflow.edit;
    const edit = nativeMutation(
      withNativePolicy(policy, {
        entityView: { ...view, role: "edit", states: spec.states },
        name: spec.name,
        title: spec.title,
        description: `修改${title}的业务字段。`,
        inputSchema: schema({ ...properties, id, revision: revisionField }, ["id", "revision"]),
        outputSchema,
      }),
      env.records,
      async (actor, input, records) => {
        const { id, revision, ...patch } = input;
        if (typeof id !== "string" || typeof revision !== "number" || !Object.keys(patch).length)
          return withoutMutation({ invalidInput: true });
        const access = nativeRowAccess(policy, actor);
        const key = { scope: actor.scope, model, id, access };
        const current = await records.read(key);
        if (!current) return withoutMutation(null);
        if ((current.values._edit_revision ?? 0) !== revision)
          return withoutMutation({ recordStale: true }, current);
        const state = nativeStateValue(current.values, workflow);
        if (typeof state !== "string" || !spec.states.includes(state))
          return withoutMutation({ invalidTransition: true }, current);
        const values = { ...current.values, ...patch };
        if (!nativeRowAllowed(access, values)) return withoutMutation(null);
        if (rules && !recordRulesAllow(rules, values))
          return withoutMutation({ invalidInput: true }, current);
        const links = await resolveLinks(actor, values);
        for (const link of links) {
          if (!Object.hasOwn(patch, link.field)) continue;
          if (link.status === "unreachable")
            return withoutMutation({ hostError: "host_unavailable" }, current);
          if (link.status !== "available") return withoutMutation(null, current);
        }
        const report = await project(actor, id, { ...values, _edit_revision: revision + 1 }, links);
        if ("invalidOutput" in report) return withoutMutation(report, current);
        return async (store, verifySnapshot) => {
          await verifySnapshot?.(current);
          const updated = await store.edit({
            ...key,
            revision,
            patch,
            state: { field: workflow.field, initial: workflow.initial, expected: state },
          });
          if (updated) return report;
          if (access && !(await store.read(key))) return null;
          return { recordStale: true };
        };
      },
      !!relations.length,
    );
    if (relations.length) inputRelations.set(edit, relations);
    edits.push(edit);
  }
  const transitions = workflow.transitions.map((step): Operation => {
    const needsRevision = workflow.edit && step.requiresHuman;
    return nativeMutation(
      withNativePolicy(policy, {
        entityView: { ...view, role: "transition", from: step.from, to: step.to },
        name: step.name,
        title: step.title,
        description: `${title}从“${step.from}”进入“${step.to}”。`,
        requiresHuman: step.requiresHuman,
        inputSchema: needsRevision
          ? schema({ id, revision: revisionField }, ["id", "revision"])
          : read.inputSchema,
        outputSchema,
      }),
      env.records,
      async (actor, input, records) => {
        if (typeof input.id !== "string") return withoutMutation(null);
        const key = {
          scope: actor.scope,
          model,
          id: input.id,
          access: nativeRowAccess(policy, actor),
        };
        const revision = needsRevision ? input.revision : undefined;
        if (needsRevision && typeof revision !== "number")
          return withoutMutation({ invalidInput: true });
        // Schema upgrades can invalidate old fields. Validate before changing the record.
        const current = await records.read(key);
        if (!current) return withoutMutation(null);
        if (typeof revision === "number" && (current.values._edit_revision ?? 0) !== revision)
          return withoutMutation({ recordStale: true }, current);
        if (rules && !recordRulesAllow(rules, current.values))
          return withoutMutation({ invalidInput: true }, current);
        const links = await resolveLinks(actor, current.values);
        const report = await project(actor, current.id, current.values, links);
        if ("invalidOutput" in report) return withoutMutation(report, current);
        return async (store, verifySnapshot) => {
          await verifySnapshot?.(current);
          const next = await store.transition({
            ...key,
            field: workflow.field,
            initial: workflow.initial,
            from: step.from,
            to: step.to,
            trackRevision: !!workflow.edit,
            expectedRevision: typeof revision === "number" ? revision : undefined,
          });
          if (!next) return null;
          if ("recordStale" in next) return next;
          return "conflict" in next
            ? { invalidTransition: true }
            : project(actor, next.id, next.values, verifySnapshot ? links : undefined);
        };
      },
      !!relations.length,
    );
  });
  return [create, read, ...edits, ...transitions];
}
