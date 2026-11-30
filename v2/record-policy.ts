import {
  type ActionSchema,
  type ActionValue,
  type Actor,
  type EntityActionView,
  type Operation,
  validFields,
} from "./core";
import type { EntityDefinition } from "./entities";

type FieldPolicy = { read?: readonly string[]; write?: readonly string[] };

export interface NativeRecordPolicy {
  row:
    | { kind: "tenant" }
    | { kind: "owner" }
    | { kind: "field"; field: string; grants: Readonly<Record<string, readonly ActionValue[]>> };
  fields?: Readonly<Record<string, FieldPolicy>>;
}

export interface NativeRecordAccess {
  field: string;
  values: readonly ActionValue[];
}

export const nativeOwnerField = "_owner_principal_id";
const grantIdentifier = /^[a-z][a-z0-9_.:-]{0,127}$/;
const fieldIdentifier = /^[a-z][a-z0-9_]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isGrantList(grants: unknown): grants is readonly string[] {
  return (
    Array.isArray(grants) && grants.every((g) => typeof g === "string" && grantIdentifier.test(g))
  );
}

export function validateNativePolicy(entity: EntityDefinition, hasRelations: boolean) {
  const policy = entity.policy;
  if (policy === undefined) return undefined;
  const invalid = () => {
    throw new Error("Invalid native record policy");
  };
  if (entity.source.kind !== "native" || !isRecord(policy) || !isRecord(policy.row))
    return invalid();
  if (hasRelations) throw new Error("Native record policy does not support host relations");
  const { row, fields } = policy;
  if (Object.keys(policy).some((key) => key !== "row" && key !== "fields")) return invalid();
  if (row.kind === "field") {
    const field = row.field;
    const definition =
      typeof field === "string" && Object.hasOwn(entity.fields, field)
        ? entity.fields[field]
        : undefined;
    if (
      !definition ||
      !fieldIdentifier.test(field) ||
      !isRecord(row.grants) ||
      Object.keys(row).some((key) => key !== "kind" && key !== "field" && key !== "grants")
    )
      return invalid();
    const fieldSchema: ActionSchema = {
      type: "object",
      properties: { [field]: definition },
      required: [field],
      additionalProperties: false,
    };
    for (const [grant, values] of Object.entries(row.grants)) {
      if (
        !grantIdentifier.test(grant) ||
        !Array.isArray(values) ||
        values.some((value) => !validFields({ [field]: value }, fieldSchema))
      )
        return invalid();
    }
  } else if ((row.kind !== "owner" && row.kind !== "tenant") || Object.keys(row).length !== 1) {
    return invalid();
  }
  if (fields !== undefined) {
    if (!isRecord(fields)) return invalid();
    for (const [field, access] of Object.entries(fields)) {
      if (
        !fieldIdentifier.test(field) ||
        !Object.hasOwn(entity.fields, field) ||
        !isRecord(access) ||
        !Object.keys(access).length ||
        Object.entries(access).some(
          ([mode, grants]) => (mode !== "read" && mode !== "write") || !isGrantList(grants),
        )
      )
        return invalid();
    }
  }
  return structuredClone(policy);
}

export function nativePolicyGrants(entity: EntityDefinition): string[] {
  const policy = entity.policy;
  if (!policy) return [];
  return [
    ...new Set([
      ...(policy.row.kind === "field" ? Object.keys(policy.row.grants) : []),
      ...Object.values(policy.fields ?? {}).flatMap(({ read, write }) => [
        ...(read ?? []),
        ...(write ?? []),
      ]),
    ]),
  ];
}

export function nativeRowAccess(
  policy: NativeRecordPolicy | undefined,
  actor: Actor,
): NativeRecordAccess | undefined {
  const row = policy?.row;
  if (row?.kind === "owner")
    return {
      field: nativeOwnerField,
      values: actor.kind && actor.principalId ? [actor.principalId] : [],
    };
  if (row?.kind === "field") {
    return {
      field: row.field,
      values: [
        ...new Set(
          Object.entries(row.grants)
            .filter(([grant]) => actor.grants.includes(grant))
            .flatMap(([, values]) => values),
        ),
      ],
    };
  }
  return undefined;
}

export function nativeRowAllowed(
  access: NativeRecordAccess | undefined,
  values: Readonly<Record<string, unknown>>,
) {
  return (
    !access ||
    (Object.hasOwn(values, access.field) &&
      access.values.some((value) => value === values[access.field]))
  );
}

function fieldAllowed(
  policy: NativeRecordPolicy,
  actor: Actor,
  field: string,
  mode: keyof FieldPolicy,
) {
  const grants =
    policy.fields && Object.hasOwn(policy.fields, field) ? policy.fields[field]?.[mode] : undefined;
  return grants === undefined || grants.some((grant) => actor.grants.includes(grant));
}

function pickSchema(schema: ActionSchema, visible: (field: string) => boolean): ActionSchema {
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(schema.properties).filter(([field]) => visible(field)),
    ),
    required: schema.required.filter(visible),
  };
}

export function nativeReadSchema(
  policy: NativeRecordPolicy | undefined,
  actor: Actor,
  schema: ActionSchema,
) {
  return policy
    ? pickSchema(schema, (field) => fieldAllowed(policy, actor, field, "read"))
    : schema;
}

type PolicyProjection = NonNullable<Operation["projectForActor"]>;
const nativeOperationPolicies = new WeakMap<PolicyProjection, NativeRecordPolicy>();

export function nativeOperationPolicy(operation: Operation) {
  return operation.projectForActor && nativeOperationPolicies.get(operation.projectForActor);
}

export function withNativePolicy<
  T extends { inputSchema: ActionSchema; outputSchema: ActionSchema; entityView: EntityActionView },
>(policy: NativeRecordPolicy | undefined, operation: T): T & Pick<Operation, "projectForActor"> {
  if (!policy) return operation;
  const projectForActor: PolicyProjection = (actor) => {
    const { inputSchema, outputSchema, entityView } = operation;
    const canWrite = (field: string) => fieldAllowed(policy, actor, field, "write");
    if (entityView.role === "create" && !inputSchema.required.every(canWrite)) return null;
    return {
      inputSchema:
        entityView.role === "create" || entityView.role === "edit"
          ? pickSchema(inputSchema, canWrite)
          : inputSchema,
      outputSchema: nativeReadSchema(policy, actor, outputSchema),
    };
  };
  nativeOperationPolicies.set(projectForActor, policy);
  return { ...operation, projectForActor };
}
