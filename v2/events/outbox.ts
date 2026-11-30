import type { Database } from "../storage/database";
import { nativeEventDeliveries, nativeRecordEvents } from "../storage/schema";
import type { NativeEventBinding, NativeRecordEventKind } from "./types";

export function bindNativeRecordOutbox({ namespace, subscribers }: NativeEventBinding) {
  const byEntity = new Map<string, { subscriberId: string; subscriberVersion: string }[]>();
  for (const { entity, id, version } of subscribers) {
    const targets = byEntity.get(entity) ?? [];
    targets.push({ subscriberId: id, subscriberVersion: version });
    byEntity.set(entity, targets);
  }
  return async (
    orm: Pick<Database["orm"], "insert">,
    record: { scope: string; model: string; id: string },
    kind: NativeRecordEventKind,
  ) => {
    const model: unknown = JSON.parse(record.model);
    if (
      !Array.isArray(model) ||
      model.length !== 2 ||
      model[0] !== namespace ||
      typeof model[1] !== "string"
    ) {
      throw new Error("Native event model does not belong to the bound pack namespace");
    }
    const entity = model[1];
    const eventId = crypto.randomUUID();
    await orm.insert(nativeRecordEvents).values({
      id: eventId,
      scope: record.scope,
      namespace,
      entity,
      recordId: record.id,
      kind,
    });
    const targets = byEntity.get(entity);
    if (targets) {
      await orm
        .insert(nativeEventDeliveries)
        .values(targets.map((target) => ({ ...target, id: crypto.randomUUID(), eventId })));
    }
  };
}
