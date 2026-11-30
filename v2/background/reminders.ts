import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { type Actor, createRuntime, type IndustryPack, validFields } from "../core";
import { nativeCollectionModel } from "../entities";
import type { Database } from "../storage/database";
import { nativeRecords } from "../storage/schema";
import { createConfigurationService } from "./configuration";

export interface WorkReminder {
  id: string;
  entity: string;
  recordId: string;
  reader: string;
  title: string;
  state: string;
  stateLabel: string;
  enteredAt: string;
  dueAt: string;
  hours: number;
}

/** Current work list, computed on demand. An episode keeps its identity across refreshes. */
export async function getReminders(
  database: Database,
  pack: IndustryPack,
  actor: Actor,
): Promise<WorkReminder[]> {
  if (!pack.reminders?.length) return [];
  const runtime = createRuntime(pack, actor);
  const service = createConfigurationService(database, {
    namespace: pack.namespace ?? pack.name,
    version: pack.version,
    resources: pack.configuration ?? [],
  });
  const reminders: WorkReminder[] = [];
  for (const rule of pack.reminders) {
    const reader = pack.operations.find(
      (op) => op.entityView?.name === rule.entity && op.entityView.role === "read",
    );
    const field = reader?.entityView?.stateField;
    const model = reader && nativeCollectionModel(reader);
    const schema = reader?.outputSchema;
    if (
      !reader ||
      reader.projectForActor ||
      !field ||
      !model ||
      !schema ||
      !runtime.catalog.some((op) => op.name === reader.name)
    )
      continue;
    const { value: hours } = await service.read(actor.scope, rule.resource);
    if (hours === 0) continue;
    const rows = await database.orm
      .select({
        id: nativeRecords.id,
        values: nativeRecords.values,
        entered: nativeRecords.stateEnteredAt,
        episode: nativeRecords.stateEpisode,
      })
      .from(nativeRecords)
      .where(
        and(
          eq(nativeRecords.scope, actor.scope),
          eq(nativeRecords.model, model),
          isNotNull(nativeRecords.stateEpisode),
          sql`${nativeRecords.values}->>${field} = ${rule.state}`,
          sql`extract(epoch from (current_timestamp - ${nativeRecords.stateEnteredAt})) >= ${hours}::numeric * 3600`,
        ),
      )
      .orderBy(asc(nativeRecords.stateEnteredAt), asc(nativeRecords.id))
      .limit(50);
    // Reminders use native titles only. A legacy row can contain a stale, previously stored label.
    const relationFields = new Set(
      reader.entityView?.relations?.flatMap((r) => [r.field, `${r.field}_label`]),
    );
    const hasEdit = pack.operations.some(
      (op) => op.entityView?.role === "edit" && op.entityView.name === rule.entity,
    );
    for (const row of rows) {
      if (!row.entered || !row.episode) continue;
      const projected = Object.fromEntries(
        Object.keys(schema.properties)
          .filter((key) => !relationFields.has(key) && Object.hasOwn(row.values, key))
          .map((key) => [key, row.values[key]]),
      );
      if (hasEdit) projected.revision = row.values._edit_revision ?? 0;
      if (!validFields({ ...projected, id: row.id }, schema)) continue;
      const titleField = Object.entries(schema.properties).find(
        ([key, prop]) => key !== "id" && key !== field && prop.type === "string" && projected[key],
      )?.[0];
      reminders.push({
        id: row.episode,
        entity: rule.entity,
        recordId: row.id,
        reader: reader.name,
        title: titleField
          ? String(projected[titleField])
          : (reader.entityView?.title ?? rule.entity),
        state: rule.state,
        stateLabel: schema.properties[field]?.["x-value-labels"]?.[rule.state] ?? rule.state,
        enteredAt: row.entered.toISOString(),
        dueAt: new Date(row.entered.getTime() + hours * 3600000).toISOString(),
        hours,
      });
    }
  }
  return reminders;
}
