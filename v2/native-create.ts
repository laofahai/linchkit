import { createHash } from "node:crypto";
import type { ActionValue, Actor } from "./core";
import {
  type createRecordStore,
  matchesCreationValues,
  type StoredRecord,
} from "./storage/records";

const flowCreateActors = new WeakSet<Actor>();

export function actorForNativeFlowCreate(actor: Actor): Actor {
  const flowActor = { ...actor };
  flowCreateActors.add(flowActor);
  return flowActor;
}

function recordId(parts: readonly unknown[]): string {
  // UUIDv8 preserves the existing public record ID format for keyed creates.
  const bytes = createHash("sha256").update(JSON.stringify(parts)).digest();
  bytes[6] = 0x80 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = bytes.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

type CreationTarget = { id: string } | { existing: StoredRecord } | { conflict: true };

export async function nativeCreationTarget(options: {
  actor: Actor;
  model: string;
  reader: string;
  records: Pick<ReturnType<typeof createRecordStore>, "read">;
  requestKey: ActionValue | undefined;
  values: StoredRecord["values"];
  canReadSubmittedRelations(): Promise<boolean>;
}): Promise<CreationTarget> {
  const { actor, model, reader, records, requestKey, values } = options;
  if (typeof requestKey !== "string" || !requestKey) return { id: crypto.randomUUID() };

  const oldParts = [actor.scope, model, requestKey];
  const scoped = actor.kind && actor.id && actor.principalId && !flowCreateActors.has(actor);
  const id = recordId(scoped ? [...oldParts, [actor.kind, actor.id, actor.principalId]] : oldParts);
  const key = { scope: actor.scope, model };
  const existing = await records.read({ ...key, id });
  if (existing) {
    const original = existing.creationValues ?? (scoped ? undefined : existing.values);
    return original &&
      (!scoped || original._baseline_unknown !== true) &&
      matchesCreationValues(original, values)
      ? { existing }
      : { conflict: true };
  }
  if (!scoped) return { id };

  // Preserve the legacy request key without assigning ownership that was never recorded.
  const legacy = await records.read({ ...key, id: recordId(oldParts) });
  if (!legacy) return { id };
  const original = legacy.creationValues;
  return actor.grants.includes(reader) &&
    original &&
    original._baseline_unknown !== true &&
    (await options.canReadSubmittedRelations()) &&
    matchesCreationValues(original, values)
    ? { existing: legacy }
    : { conflict: true };
}
