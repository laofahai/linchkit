import { isDeepStrictEqual } from "node:util";
import type { EntityDefinition } from "./entities";
import type { PackDefinition } from "./installed";
import type { ModuleSource } from "./module-composition";

function incompatible(): never {
  throw new Error("Persisted module field change requires a migration");
}

/** Preserve reserved fields in the compatibility ledger only. Bind and activate the effective pack. */
export function reconcileModuleRetention(
  previous: PackDefinition | undefined,
  next: PackDefinition,
): PackDefinition {
  if (!previous || (!previous.composition && !next.composition)) return next;
  const previousSources = new Map(Object.entries(previous.composition?.sources ?? {}));
  const nextSources = new Map(Object.entries(next.composition?.sources ?? {}));
  const installed = new Set(next.composition?.modules.map(({ id }) => id));
  const previouslyInstalled = new Set(previous.composition?.modules.map(({ id }) => id));
  const namespace = previous.namespace ?? previous.name;
  const priorEntities = new Map(previous.entities?.map((entity) => [entity.name, entity]));
  const priorRelations = previous.relations ?? [];

  function preserveOwnership(path: string, owner: ModuleSource | undefined) {
    if (!owner) {
      // A legacy ledger cannot attest who declared a field it already contains.
      nextSources.delete(path);
      return;
    }
    const declared = next.composition ? nextSources.get(path)?.id : (next.namespace ?? next.name);
    if (declared !== owner.id || (next.composition && !installed.has(owner.id))) incompatible();
  }

  function reconcileEntity(current: EntityDefinition): EntityDefinition {
    const old = priorEntities.get(current.name);
    if (current.source.kind !== "native" || old?.source.kind !== "native") return current;
    const entityPath = `entities.${current.name}`;
    preserveOwnership(entityPath, previousSources.get(entityPath));
    const retainedFields = new Map<string, EntityDefinition["fields"][string]>();
    const priorAccess = new Map(Object.entries(old.policy?.fields ?? {}));
    const access = new Map(Object.entries(current.policy?.fields ?? {}));
    const row = current.policy?.row ?? { kind: "tenant" };

    for (const [name, field] of Object.entries(old.fields)) {
      const path = `${entityPath}.fields.${name}`;
      const accessPath = `${entityPath}.policy.fields.${name}`;
      const owner = previousSources.get(path);
      const oldAccess = priorAccess.get(name);
      if (Object.hasOwn(current.fields, name)) {
        preserveOwnership(path, owner);
        if (!owner) nextSources.delete(accessPath);
        // Restoring a dormant field must keep the old shape and protection even
        // if the admission path is also validating an explicit data release.
        if (owner && !previouslyInstalled.has(owner.id)) {
          const restored = current.fields[name];
          if (
            !restored ||
            restored.required ||
            restored.type !== field.type ||
            (restored.minimum ?? -Infinity) > (field.minimum ?? -Infinity) ||
            (restored.minLength ?? 0) > (field.minLength ?? 0) ||
            !isDeepStrictEqual(oldAccess, access.get(name))
          )
            incompatible();
        }
        continue;
      }

      if (
        field.required ||
        !next.composition ||
        next.composition.modules[0]?.id !== namespace ||
        !owner ||
        owner.id === namespace ||
        installed.has(owner.id) ||
        nextSources.has(path) ||
        !isDeepStrictEqual(old.policy?.row ?? { kind: "tenant" }, row) ||
        (row.kind === "field" && row.field === name) ||
        priorRelations.some((relation) => relation.from === current.name && relation.field === name)
      )
        incompatible();

      retainedFields.set(name, field);
      nextSources.set(path, owner);
      if (oldAccess) {
        access.set(name, oldAccess);
        nextSources.set(accessPath, owner);
      }
    }

    if (!retainedFields.size) return current;
    return {
      ...current,
      fields: { ...current.fields, ...Object.fromEntries(retainedFields) },
      ...(access.size && { policy: { row, fields: Object.fromEntries(access) } }),
    };
  }

  const entities = next.entities?.map(reconcileEntity);
  return {
    ...next,
    ...(entities && { entities }),
    ...(next.composition && {
      composition: { ...next.composition, sources: Object.fromEntries(nextSources) },
    }),
  };
}
