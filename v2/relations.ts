import type { HostReader } from "./connectors/host";
import type { Actor, RelationDefinition, RelationResult } from "./core";
import type { EntityDefinition } from "./entities";

export interface BoundRelation extends RelationDefinition {
  hostField: string;
}

/** A cross-store reference keeps only the numeric target ID in the native row. */
export function bindRelations(
  declarations: readonly RelationDefinition[],
  entities: readonly EntityDefinition[],
  reader?: HostReader,
): Map<string, BoundRelation[]> {
  if (!Array.isArray(declarations)) throw new Error("Invalid relation declarations");
  const bySource = new Map<string, BoundRelation[]>();
  for (const relation of declarations) {
    const source = entities.find((e) => e.name === relation?.from);
    const target = entities.find((e) => e.name === relation?.to);
    const field = relation?.field;
    const labelKey = `${field}_label`;
    const bound = bySource.get(relation?.from) ?? [];
    if (
      source?.source.kind !== "native" ||
      target?.source.kind !== "host" ||
      !Object.hasOwn(source.fields, field) ||
      source.fields[field]?.type !== "integer" ||
      !Object.hasOwn(target.fields, relation.labelField) ||
      target.fields[relation.labelField]?.type !== "string" ||
      !target.source.mapping[relation.labelField] ||
      typeof relation.title !== "string" ||
      !relation.title.trim() ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(labelKey) ||
      Object.hasOwn(source.fields, labelKey) ||
      source.workflow?.field === labelKey ||
      bound.some((r) => r.field === field)
    )
      throw new Error("Invalid native-to-host relation");
    if (!reader?.readFor) throw new Error("A host relation requires a principal-aware reader");
    bound.push({ ...relation, hostField: target.source.mapping[relation.labelField] });
    bySource.set(source.name, bound);
  }
  return bySource;
}

export async function resolveRelations(
  bindings: readonly BoundRelation[],
  values: Record<string, unknown>,
  actor: Actor,
  host?: HostReader,
): Promise<RelationResult[]> {
  return Promise.all(
    bindings.map(async ({ field, title, to, hostField }): Promise<RelationResult> => {
      const base = { field, title };
      const id = values[field];
      if (id === undefined || id === null) return { ...base, status: "unset" };
      const reader = `read_${to}`;
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !actor.id ||
        !actor.principalId ||
        !actor.kind ||
        !actor.grants.includes(reader) ||
        !host?.readFor
      )
        return { ...base, status: "unavailable" };
      try {
        const row = await host.readFor(actor, id);
        const label = row && Object.hasOwn(row, hostField) ? row[hostField] : undefined;
        if (typeof label !== "string") return { ...base, status: "unavailable" };
        return { ...base, status: "available", reader, id, label };
      } catch {
        return { ...base, status: "unreachable" };
      }
    }),
  );
}
