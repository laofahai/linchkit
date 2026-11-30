import { isDeepStrictEqual } from "node:util";
import { type ActionValue, validFields } from "./core";
import type { EntityDefinition } from "./entities";
import type { PackDefinition } from "./installed";
import { reconcileModuleRetention } from "./module-retention";
import { nativeOwnerField } from "./record-policy";
import { bindRecordRules, recordRulesAllow } from "./record-rules";
import type { Database } from "./storage/database";
import { packContractLockKey, packContractModel, packContractScope } from "./storage/pack-contract";

export function assertCompatible(previous: PackDefinition, next: PackDefinition) {
  const incompatible = () => {
    throw new Error("Persisted model change requires a migration");
  };
  for (const old of previous.relations ?? []) {
    if (
      !next.relations?.some((r) => r.from === old.from && r.field === old.field && r.to === old.to)
    )
      incompatible();
  }
  for (const old of previous.entities ?? []) {
    if (old.source.kind !== "native") continue;
    if ((previous.namespace ?? previous.name) !== (next.namespace ?? next.name)) incompatible();
    const current = next.entities?.find((item) => item.name === old.name);
    if (current?.source.kind !== "native") throw new Error("Persisted model requires a migration");
    if (
      !isDeepStrictEqual(
        old.policy?.row ?? { kind: "tenant" },
        current.policy?.row ?? { kind: "tenant" },
      )
    )
      incompatible();
    const priorAccess = new Map(Object.entries(old.policy?.fields ?? {}));
    const currentAccess = new Map(Object.entries(current.policy?.fields ?? {}));
    for (const [name, field] of Object.entries(old.fields)) {
      const after = current.fields[name];
      if (
        !after ||
        after.type !== field.type ||
        (field.required && !after.required) ||
        (after.minimum ?? -Infinity) > (field.minimum ?? -Infinity) ||
        (after.minLength ?? 0) > (field.minLength ?? 0) ||
        !isDeepStrictEqual(priorAccess.get(name), currentAccess.get(name))
      )
        incompatible();
    }
    for (const [name, field] of Object.entries(current.fields)) {
      if (field.required && !old.fields[name]?.required) incompatible();
    }
    if (!old.workflow && current.workflow) incompatible();
    for (const added of next.relations ?? []) {
      if (
        added.from === old.name &&
        Object.hasOwn(old.fields, added.field) &&
        !previous.relations?.some((r) => r.from === added.from && r.field === added.field)
      )
        incompatible();
    }
    if (
      old.workflow &&
      (old.workflow.field !== current.workflow?.field ||
        old.workflow.states.some((state) => !current.workflow?.states.includes(state)))
    )
      incompatible();
  }
}

export function packContractKey(namespace: string) {
  return { scope: packContractScope, model: packContractModel, id: namespace };
}

export function persistedPackDefinition(pack: PackDefinition): PackDefinition {
  return {
    name: pack.name,
    namespace: pack.namespace ?? pack.name,
    version: pack.version,
    entities: (pack.entities ?? []).filter((entity) => entity.source.kind === "native"),
    relations: pack.relations ?? [],
    ...(pack.rules?.length && { rules: pack.rules }),
    ...(pack.composition && { composition: pack.composition }),
  };
}

type RequiredFieldUpgrade = { expectedVersion: string; backfills: readonly unknown[] };
type PackContractRow = {
  manifest: string;
  version: string;
  upgrade: RequiredFieldUpgrade | null;
  supersededVersions: string[] | null;
};
type ContractSql = Database["client"];

export async function withPackContract<T>(
  database: Database,
  namespace: string,
  use: (sql: ContractSql, current?: PackContractRow) => Promise<T>,
) {
  return database.client.begin("isolation level read committed", async (tx) => {
    // TransactionSql omits the template-call signature from its mapped Sql type.
    const sql = tx as unknown as ContractSql;
    // Serialize concurrent first installs and subsequent updates in this namespace.
    await sql`select pg_advisory_xact_lock(hashtextextended(${packContractLockKey(namespace)}, 0))`;
    const [prior] = await sql<PackContractRow[]>`select values->>'manifest' as manifest,
      (values->>'manifest')::jsonb->>'version' as version, values->'required_field_upgrade' as upgrade,
      values->'superseded_writer_versions' as "supersededVersions" from linchkit_native_records
      where scope=${packContractScope} and model=${packContractModel} and id=${namespace}`;
    return use(sql, prior);
  });
}

export function assertWriterVersionAvailable(current: PackContractRow, version: string) {
  if (
    current.version !== version &&
    (current.upgrade?.expectedVersion === version || current.supersededVersions?.includes(version))
  )
    throw new Error(`Cannot admit superseded pack version ${version}`);
}

export async function savePackContract(options: {
  sql: ContractSql;
  namespace: string;
  manifest: string;
  version: string;
  current?: PackContractRow;
  upgrade?: RequiredFieldUpgrade;
}) {
  const { sql, namespace, manifest, version, current } = options;
  const upgrade = options.upgrade ?? current?.upgrade;
  const supersededVersions = new Set(current?.supersededVersions ?? []);
  if (current?.upgrade) supersededVersions.add(current.upgrade.expectedVersion);
  if (current && current.version !== version) supersededVersions.add(current.version);
  const values = JSON.stringify({
    manifest,
    ...(upgrade && { required_field_upgrade: upgrade }),
    superseded_writer_versions: [...supersededVersions],
  });
  await sql`insert into linchkit_native_records(scope,model,id,values)
    values(${packContractScope},${packContractModel},${namespace},${values}::jsonb)
    on conflict (scope,model,id) do update set values=excluded.values`;
}

function validateSnapshot(
  value: Record<string, unknown>,
  entity: EntityDefinition,
  snapshot: "current" | "creation",
  afterBackfill: boolean,
) {
  const { workflow, fields, policy } = entity;
  const fieldsOnly = { ...value };
  // Internal revision/baseline markers may occur in older snapshots.
  if (!Object.hasOwn(fields, "_edit_revision")) delete fieldsOnly._edit_revision;
  if (!Object.hasOwn(fields, "_baseline_unknown")) delete fieldsOnly._baseline_unknown;
  if (policy?.row.kind === "owner") {
    const owner = fieldsOnly[nativeOwnerField];
    if (snapshot === "current" && (typeof owner !== "string" || !owner))
      throw new Error("Historical record owner requires a migration");
    delete fieldsOnly[nativeOwnerField];
  }
  if (workflow && (snapshot === "current" || Object.hasOwn(fieldsOnly, workflow.field))) {
    if (!workflow.states.some((state) => state === fieldsOnly[workflow.field]))
      throw new Error("Historical workflow state requires a migration");
    delete fieldsOnly[workflow.field];
  }
  if (
    !validFields(fieldsOnly, {
      type: "object",
      properties: fields,
      // An admitted historical snapshot may predate multiple required-field releases.
      required:
        afterBackfill && snapshot === "creation"
          ? []
          : Object.keys(fields).filter((name) => fields[name]?.required),
      additionalProperties: false,
    })
  ) {
    throw new Error("Historical record requires a migration");
  }
}

export async function validatePackHistory(
  sql: ContractSql,
  pack: PackDefinition,
  backfills?: ReadonlyMap<string, Record<string, ActionValue>>,
) {
  const namespace = pack.namespace ?? pack.name;
  // Scan in bounded batches without copying customer values into the retained manifest.
  const prefix = `${JSON.stringify([namespace]).slice(0, -1)},`;
  const entities = pack.entities ?? [];
  const models = new Map(
    entities.map((entity) => [JSON.stringify([namespace, entity.name]), entity]),
  );
  const rules = bindRecordRules(pack.rules ?? [], entities);
  for await (const rows of sql`select model, values, creation_values from linchkit_native_records
    where starts_with(model, ${prefix})`.cursor(128)) {
    for (const row of rows) {
      const entity = models.get(row.model);
      if (!entity) throw new Error("Historical entity requires a migration");
      const current = { ...backfills?.get(entity.name), ...row.values };
      validateSnapshot(current, entity, "current", Boolean(backfills));
      if (backfills && !recordRulesAllow(rules.get(entity.name) ?? [], current))
        throw new Error("Historical record violates a candidate record rule");
      if (row.creation_values)
        validateSnapshot(row.creation_values, entity, "creation", Boolean(backfills));
    }
  }
}

export async function recordPackContract(
  database: Database,
  pack: PackDefinition,
  assertCurrent?: (current?: Readonly<PackContractRow>) => void,
) {
  const namespace = pack.namespace ?? pack.name;
  await withPackContract(database, namespace, async (sql, prior) => {
    assertCurrent?.(prior);
    const previous = prior && (JSON.parse(prior.manifest) as PackDefinition);
    const contract = reconcileModuleRetention(previous, persistedPackDefinition(pack));
    const manifest = JSON.stringify(contract);
    if (previous) {
      assertCompatible(previous, contract);
      if (prior.upgrade) assertWriterVersionAvailable(prior, pack.version);
      if (isDeepStrictEqual(previous, JSON.parse(manifest))) return assertCurrent?.(prior);
    } else {
      // Upgrade installations created before this ledger existed.
      await validatePackHistory(sql, contract);
    }
    assertCurrent?.(prior);
    await savePackContract({ sql, namespace, manifest, version: pack.version, current: prior });
    // A candidate superseded during the write must roll back with its admission.
    assertCurrent?.(prior);
  });
}
