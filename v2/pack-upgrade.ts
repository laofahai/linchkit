import { isDeepStrictEqual } from "node:util";
import type { HostProvider } from "./connectors/installed";
import { type ActionValue, validFields } from "./core";
import { loadPackModule, type PackDefinition } from "./installed";
import { reconcileModuleRetention } from "./module-retention";
import {
  assertCompatible,
  assertWriterVersionAvailable,
  persistedPackDefinition,
  savePackContract,
  validatePackHistory,
  withPackContract,
} from "./pack-contract";
import { bindRecordRules, recordRulesAllow } from "./record-rules";
import type { Database } from "./storage/database";

interface RequiredFieldBackfill {
  entity: string;
  field: string;
  value: ActionValue;
}

interface PackUpgradeOptions {
  database: Database;
  modulePath: string;
  host?: HostProvider;
  expectedVersion: string;
  backfills: readonly RequiredFieldBackfill[];
}

function normalizeBackfills(input: readonly RequiredFieldBackfill[]) {
  if (!Array.isArray(input) || !input.length)
    throw new Error("Declare at least one required field backfill");
  const byPath = new Map<string, RequiredFieldBackfill>();
  for (const item of input) {
    if (
      !item ||
      Object.keys(item).length !== 3 ||
      typeof item.entity !== "string" ||
      typeof item.field !== "string" ||
      !(
        typeof item.value === "string" ||
        typeof item.value === "boolean" ||
        Number.isFinite(item.value)
      )
    )
      throw new Error("Invalid backfill literal declaration");
    const key = JSON.stringify([item.entity, item.field]);
    if (byPath.has(key)) throw new Error("Duplicate required field backfill declaration");
    byPath.set(key, {
      entity: item.entity,
      field: item.field,
      value: item.value === 0 ? 0 : item.value,
    });
  }
  return new Map([...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function planBackfill(
  previous: PackDefinition,
  candidate: PackDefinition,
  declared: ReadonlyMap<string, RequiredFieldBackfill>,
) {
  const changes = new Map<string, Record<string, ActionValue>>();
  const oldEntities = new Map(previous.entities?.map((entity) => [entity.name, entity]));
  const rules = bindRecordRules(candidate.rules ?? [], candidate.entities ?? []);
  const entities = candidate.entities?.map((entity) => {
    const old = oldEntities.get(entity.name);
    if (!old) return entity;
    const additions: [string, ActionValue][] = [];
    const fields = Object.fromEntries(
      Object.entries(entity.fields).map(([field, definition]) => {
        if (!definition.required || old.fields[field]?.required) return [field, definition];
        const item = declared.get(JSON.stringify([entity.name, field]));
        if (!item)
          throw new Error(`Required field ${entity.name}.${field} requires an explicit backfill`);
        if (
          (entity.policy?.row.kind === "field" && entity.policy.row.field === field) ||
          candidate.relations?.some(
            (relation) => relation.from === entity.name && relation.field === field,
          )
        )
          throw new Error("Backfill requires a scalar field outside row access and host relations");
        const values = { [field]: item.value };
        if (
          !validFields(values, {
            type: "object",
            properties: { [field]: definition },
            required: [field],
            additionalProperties: false,
          }) ||
          !recordRulesAllow(rules.get(entity.name) ?? [], values)
        )
          throw new Error(`Invalid backfill literal for ${entity.name}.${field}`);
        additions.push([field, item.value]);
        // The compatibility check must only overlook the explicitly planned required flag.
        return [field, { ...definition, required: false }];
      }),
    );
    if (additions.length) changes.set(entity.name, Object.fromEntries(additions));
    return { ...entity, fields };
  });
  const planned = [...changes.values()].reduce(
    (sum, fields) => sum + Object.keys(fields).length,
    0,
  );
  if (planned !== declared.size)
    throw new Error(
      "Each backfill must target a newly required field on an existing native entity",
    );
  assertCompatible(previous, { ...candidate, entities });
  return changes;
}

/** Backfill and admit the candidate under the same lock used to fence native writers. */
export async function upgradePack({
  database,
  modulePath,
  host,
  expectedVersion,
  backfills,
}: PackUpgradeOptions) {
  if (typeof expectedVersion !== "string" || !expectedVersion.trim())
    throw new Error("Expected an active pack version");
  const declarations = normalizeBackfills(backfills);
  const { definition } = await loadPackModule(database, modulePath, host);
  const effective = persistedPackDefinition(definition);
  const { version } = effective;
  const namespace = effective.namespace ?? effective.name;
  if (version === expectedVersion)
    throw new Error("A required field upgrade needs a new pack version");
  const receipt = { expectedVersion, backfills: [...declarations.values()] };

  return withPackContract(database, namespace, async (sql, current) => {
    if (!current) throw new Error("Required field upgrade needs an admitted pack contract");
    const previous = JSON.parse(current.manifest) as PackDefinition;
    if (previous.version !== expectedVersion && previous.version !== version)
      throw new Error(`Expected active pack version ${expectedVersion}; found ${previous.version}`);
    const candidate = reconcileModuleRetention(previous, effective);
    const manifest = JSON.stringify(candidate);
    if (
      isDeepStrictEqual(previous, JSON.parse(manifest)) &&
      isDeepStrictEqual(current.upgrade, receipt)
    )
      return { status: "already_applied" as const, version, updatedRecords: 0 };
    if (previous.version !== expectedVersion)
      throw new Error(`Expected active pack version ${expectedVersion}; found ${previous.version}`);
    assertWriterVersionAvailable(current, version);

    const planned = planBackfill(previous, candidate, declarations);
    await validatePackHistory(sql, candidate, planned);
    let updatedRecords = 0;
    for (const [entity, fields] of planned) {
      const model = JSON.stringify([namespace, entity]);
      const values = JSON.stringify(fields);
      // Keep true creation snapshots. A legacy retry gets the pre-backfill baseline
      // with the same unknown marker used when editing an old record.
      const updated = await sql`update linchkit_native_records set
        creation_values=coalesce(creation_values, "values" || '{"_baseline_unknown":true}'::jsonb),
        "values"=${values}::jsonb || "values"
        where model=${model} and exists (
          select 1 from jsonb_object_keys(${values}::jsonb) as selected(field)
          where not ("values" ? selected.field)
        )`;
      updatedRecords += updated.count;
    }
    await savePackContract({ sql, namespace, manifest, version, current, upgrade: receipt });
    return { status: "applied" as const, version, updatedRecords };
  });
}
