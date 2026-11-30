import type { EntityDefinition } from "./entities";

export interface RecordRule {
  readonly id: string;
  readonly entity: string;
  readonly field: string;
  readonly minimum: number;
}

export function bindRecordRules(
  declarations: readonly RecordRule[],
  entities: readonly EntityDefinition[],
) {
  if (!Array.isArray(declarations)) throw new Error("Invalid record rules");
  const entityIndex = new Map(entities.map((entity) => [entity.name, entity]));
  const ids = new Set<string>();
  const byEntity = new Map<string, RecordRule[]>();
  for (const declaration of declarations) {
    const entity = entityIndex.get(declaration?.entity);
    const field =
      entity && Object.hasOwn(entity.fields, declaration.field)
        ? entity.fields[declaration.field]
        : undefined;
    if (
      typeof declaration?.id !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(declaration.id) ||
      entity?.source.kind !== "native" ||
      (field?.type !== "integer" && field?.type !== "number") ||
      !Number.isFinite(declaration.minimum)
    ) {
      throw new Error("Invalid numeric record rule");
    }
    if (ids.has(declaration.id)) throw new Error(`Duplicate record rule ${declaration.id}`);
    ids.add(declaration.id);
    const rules = byEntity.get(declaration.entity) ?? [];
    rules.push({ ...declaration });
    byEntity.set(declaration.entity, rules);
  }
  return byEntity;
}

export function recordRulesAllow(
  rules: readonly RecordRule[],
  values: Readonly<Record<string, unknown>>,
) {
  return rules.every(({ field, minimum }) => {
    if (!Object.hasOwn(values, field)) return true;
    const value = values[field];
    return typeof value === "number" && Number.isFinite(value) && value >= minimum;
  });
}
