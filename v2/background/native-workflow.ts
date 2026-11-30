import { createHash } from "node:crypto";
import type { EntityDefinition } from "../entities";
import { packContractKey } from "../pack-contract";
import type { Database } from "../storage/database";
import { InvestigationError, type ObservationSource } from "./investigation";

/** A bounded snapshot of records whose current state episode began in the requested window. */
export function nativeWorkflowSource(
  database: Database,
  options: {
    organization: string;
    namespace: string;
    entity: EntityDefinition;
    compareFields?: readonly string[];
  },
) {
  const { organization, namespace, entity, compareFields = [] } = options;
  const { workflow } = entity;
  if (entity.policy !== undefined)
    throw new Error("Native investigation requires an entity without a record policy");
  if (
    !organization.trim() ||
    !namespace.trim() ||
    entity.source.kind !== "native" ||
    !workflow ||
    !/^[a-z][a-z0-9_]{0,58}$/.test(entity.name) ||
    compareFields.length > 5 ||
    compareFields.some((field) => !Object.hasOwn(entity.fields, field))
  )
    throw new Error("Expected a scoped native workflow and declared comparison fields");

  const model = JSON.stringify([namespace, entity.name]);
  const reader = `read_${entity.name}`;
  const sql = database.client;
  const contract = packContractKey(namespace);
  const fieldPath = `entities.${entity.name}.fields.`;
  return {
    async read({ organization: requested, query, signal }) {
      signal.throwIfAborted();
      if (requested !== organization) throw new InvestigationError("source_unavailable");
      // The worker can hold a stale SDK declaration. Check policy and retained fields
      // in the same snapshot as the evidence query. Legacy manifests remain readable.
      const rows = await sql<
        (
          | { unavailable: boolean; id: null }
          | {
              unavailable: boolean;
              id: string;
              state: string;
              episode: string;
              entered: string;
              created: string;
              compared: string[];
              changed: string[];
            }
        )[]
      >`
        with contract_status as (
          select exists (
            select 1 from linchkit_native_records as ledger
            cross join lateral (select (ledger."values" ->> 'manifest')::jsonb as definition) as manifest
            cross join lateral jsonb_array_elements(manifest.definition -> 'entities') as definitions(entity)
            where ledger.scope = ${contract.scope} and ledger.model = ${contract.model}
              and ledger.id = ${contract.id} and entity ->> 'name' = ${entity.name}
              and (entity ? 'policy' or exists (
                select 1 from unnest(${sql.array([...compareFields])}::text[]) as comparison(field)
                cross join lateral jsonb_extract_path_text(
                  manifest.definition, 'composition', 'sources', ${fieldPath}::text || comparison.field, 'id'
                ) as declaration(owner)
                where declaration.owner is not null and not exists (
                  select 1 from jsonb_array_elements(manifest.definition -> 'composition' -> 'modules') as active(module)
                  where active.module ->> 'id' = declaration.owner
                )
              ))
          ) as unavailable
        )
        select contract_status.unavailable, records.* from contract_status
        left join lateral (
          select id, state_episode as episode, created_at as created, state_entered_at as entered,
            "values" ->> ${workflow.field} as state,
            array(select name from unnest(${sql.array([...compareFields])}::text[]) as field(name)
              where not (creation_values ? '_baseline_unknown') and creation_values ? name and "values" ? name) as compared,
            array(select name from unnest(${sql.array([...compareFields])}::text[]) as field(name)
              where not (creation_values ? '_baseline_unknown') and creation_values ? name and "values" ? name
                and creation_values -> name is distinct from "values" -> name) as changed
          from linchkit_native_records
          where not contract_status.unavailable and scope = ${organization} and model = ${model}
            and state_episode is not null and ("values" ->> ${workflow.field}) = any(${sql.array([...workflow.states])}::text[])
            and state_entered_at >= ${query.from} and state_entered_at < ${query.to}
          order by state_entered_at desc, id
          limit ${query.limit}
        ) as records on true
        order by records.entered desc, records.id`;
      signal.throwIfAborted();
      if (rows[0]?.unavailable) throw new InvestigationError("source_unavailable");
      return rows.flatMap((row) => {
        if (row.id === null) return [];
        const state = workflow.stateLabels?.[row.state] ?? row.state;
        const comparisons = row.compared.map(
          (field) =>
            `${entity.fields[field]?.title}与建单时${row.changed.includes(field) ? "不同" : "一致"}`,
        );
        const occurredAt = new Date(row.entered).toISOString();
        const summary = [
          `${entity.title}建单于 ${new Date(row.created).toISOString()}`,
          `当前状态为“${state}”，本次进入该状态的时间为 ${occurredAt}`,
          ...comparisons,
        ].join("。");
        const digest = createHash("sha256")
          .update(JSON.stringify([row.episode, summary]))
          .digest("hex");
        return [{ id: digest, occurredAt, summary, recordRef: { reader, id: row.id } }];
      });
    },
  } satisfies ObservationSource;
}
