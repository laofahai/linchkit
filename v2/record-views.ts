import type { InputField, Operation } from "./core";

export const recordDetailSlot = "record_detail";

/** Ordered scalar fields contributed to a record's detail view. */
export interface RecordPanel {
  readonly id: string;
  readonly entity: string;
  readonly title: string;
  readonly fields: readonly string[];
}

const identifier = /^[a-z][a-z0-9_]{0,63}$/;

export function bindRecordPanels(
  declarations: readonly RecordPanel[],
  readers: readonly Operation[],
): Map<string, RecordPanel[]> {
  if (!Array.isArray(declarations)) throw new Error("Invalid record panel declarations");
  const propertiesByEntity = new Map(
    readers.flatMap((reader) =>
      reader.entityView?.role === "read" && reader.outputSchema
        ? [[reader.entityView.name, reader.outputSchema.properties] as const]
        : [],
    ),
  );
  const byEntity = new Map<string, RecordPanel[]>();
  for (const panel of declarations) {
    if (
      !panel ||
      typeof panel.id !== "string" ||
      !identifier.test(panel.id) ||
      typeof panel.entity !== "string" ||
      typeof panel.title !== "string" ||
      !panel.title.trim() ||
      !Array.isArray(panel.fields) ||
      panel.fields.length === 0
    ) {
      throw new Error("Invalid record panel declaration");
    }
    const { id, entity, title } = panel;
    const properties = propertiesByEntity.get(entity);
    if (!properties) throw new Error(`Unknown record panel target ${entity}`);
    const fields = [...panel.fields];
    if (
      new Set(fields).size !== fields.length ||
      fields.some((field) => typeof field !== "string" || !Object.hasOwn(properties, field))
    ) {
      throw new Error(`Unknown or duplicate field in record panel ${entity}.${id}`);
    }
    const bound = byEntity.get(entity) ?? [];
    if (bound.some((existing) => existing.id === id)) {
      throw new Error(`Duplicate record panel ${entity}.${id}`);
    }
    bound.push({ id, entity, title, fields });
    byEntity.set(entity, bound);
  }
  return byEntity;
}

export function visibleRecordPanels(
  panels: readonly RecordPanel[],
  properties: Readonly<Record<string, InputField>>,
): RecordPanel[] {
  return panels.flatMap((panel) => {
    const fields = panel.fields.filter((field) => Object.hasOwn(properties, field));
    return fields.length ? [{ ...panel, fields }] : [];
  });
}
