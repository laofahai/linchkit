import type { ActionValue, InputField } from "../core";
import { type RecordPanel, recordDetailSlot } from "../record-views";
import { SurfaceTitle } from "./presentation";

export function displayRecordField(field: InputField | undefined, value: ActionValue | undefined) {
  if (value === undefined) return "—";
  const labels = field?.["x-value-labels"];
  if (labels && Object.hasOwn(labels, String(value))) return labels[String(value)];
  return typeof value === "boolean" ? (value ? "是" : "否") : String(value);
}

export function RecordPanels({
  panels,
  properties,
  row,
}: {
  panels: readonly RecordPanel[];
  properties: Readonly<Record<string, InputField>>;
  row: Readonly<Record<string, ActionValue>>;
}) {
  return panels.map((panel) => {
    const fields = panel.fields.filter(
      (field) => Object.hasOwn(properties, field) && Object.hasOwn(row, field),
    );
    if (!fields.length) return null;
    return (
      <section
        key={panel.id}
        aria-label={panel.title}
        data-record-view-slot={recordDetailSlot}
        data-record-panel={panel.id}
        className="border-t p-4 sm:p-5"
      >
        <SurfaceTitle>{panel.title}</SurfaceTitle>
        <dl className="mt-4 grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
          {fields.map((field) => (
            <div key={field}>
              <dt className="mb-1 text-xs font-medium text-muted-foreground">
                {properties[field]?.title}
              </dt>
              <dd className="break-words font-medium">
                {displayRecordField(properties[field], row[field])}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    );
  });
}
