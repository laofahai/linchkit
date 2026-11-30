import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withPackContract } from "../pack-contract";
import type { Database } from "../storage/database";
import { packContractScope } from "../storage/pack-contract";

// These models cannot collide with the JSON-array keys used by application entities.
const candidateModel = "linchkit:release-candidate:v1";
const activeModel = "linchkit:release-active:v1";

export interface ReleaseCandidate {
  namespace: string;
  generation: string;
  version: string;
  revision: string;
}

interface PreparedRelease extends ReleaseCandidate {
  modelDigest: string;
}

export function releaseModelDigest(manifest: string) {
  return createHash("sha256").update(manifest).digest("hex");
}

export class ReleaseActivationError extends Error {
  constructor(
    readonly code:
      | "release_candidate_invalid"
      | "release_contract_missing"
      | "release_candidate_conflict"
      | "release_candidate_unknown"
      | "release_precondition_failed"
      | "release_schema_changed",
    message: string,
  ) {
    super(message);
  }
}

function candidateKey(candidate: Pick<ReleaseCandidate, "namespace" | "generation">) {
  return JSON.stringify([candidate.namespace, candidate.generation]);
}

export async function prepareRelease(
  database: Database,
  candidate: ReleaseCandidate,
  expectedModelDigest: string,
) {
  if (
    !candidate.namespace?.trim() ||
    !candidate.version?.trim() ||
    !candidate.revision?.trim() ||
    candidate.revision === "dev" ||
    !/^[a-f0-9]{64}$/.test(candidate.generation)
  )
    throw new ReleaseActivationError(
      "release_candidate_invalid",
      "Coordinated release requires an immutable named candidate",
    );
  await withPackContract(database, candidate.namespace, async (sql, contract) => {
    if (!contract)
      throw new ReleaseActivationError(
        "release_contract_missing",
        "Release candidate requires an admitted application contract",
      );
    if (contract.version !== candidate.version)
      throw new ReleaseActivationError(
        "release_schema_changed",
        "Code release candidates must keep the admitted pack version; plan model upgrades separately with operator draining.",
      );
    const digest = releaseModelDigest(contract.manifest);
    if (digest !== expectedModelDigest)
      throw new ReleaseActivationError(
        "release_schema_changed",
        "The admitted model changed while preparing this code release; reload and validate its candidate against the current model.",
      );
    const prepared: PreparedRelease = { ...candidate, modelDigest: digest };
    const id = candidateKey(candidate);
    const [prior] = await sql<{ values: PreparedRelease }[]>`
      select values from linchkit_native_records
      where scope=${packContractScope} and model=${candidateModel} and id=${id}`;
    if (prior) {
      if (!isDeepStrictEqual(prior.values, prepared))
        throw new ReleaseActivationError(
          "release_candidate_conflict",
          "Release generation is already bound to a different candidate",
        );
      return;
    }
    const values = JSON.stringify(prepared);
    await sql`insert into linchkit_native_records(scope,model,id,values)
      values(${packContractScope},${candidateModel},${id},${values}::jsonb)`;
  });
}

export async function activeRelease(database: Database, namespace: string) {
  const [row] = await database.client<{ values: PreparedRelease }[]>`
    select values from linchkit_native_records
    where scope=${packContractScope} and model=${activeModel} and id=${namespace}`;
  return row?.values ?? null;
}

export async function releaseStatus(database: Database, namespace: string) {
  const rows = await database.client<{ model: string; values: PreparedRelease }[]>`
    select model, values from linchkit_native_records where scope=${packContractScope}
      and ((model=${activeModel} and id=${namespace})
        or (model=${candidateModel} and values->>'namespace'=${namespace}))`;
  return {
    namespace,
    active: rows.find((row) => row.model === activeModel)?.values ?? null,
    candidates: rows.filter((row) => row.model === candidateModel).map((row) => row.values),
  };
}

/** Publish a prepared immutable release; startup never changes the active pointer. */
export async function activateRelease(
  database: Database,
  options: { namespace: string; generation: string; expectedGeneration: string | null },
) {
  const { namespace, generation, expectedGeneration } = options;
  if (!namespace?.trim() || !generation || !(expectedGeneration === null || expectedGeneration))
    throw new ReleaseActivationError(
      "release_candidate_invalid",
      "Activation requires a namespace, candidate and explicit expected generation",
    );
  // This is also the schema-upgrade lock: a superseded writer cannot race activation.
  return withPackContract(database, namespace, async (sql, contract) => {
    const id = candidateKey(options);
    const [prepared] = await sql<{ values: PreparedRelease }[]>`
      select values from linchkit_native_records
      where scope=${packContractScope} and model=${candidateModel} and id=${id}`;
    if (!prepared)
      throw new ReleaseActivationError(
        "release_candidate_unknown",
        "Unknown release candidate; start its coordinated replica first",
      );
    const candidate = prepared.values;
    if (
      !contract ||
      contract.version !== candidate.version ||
      releaseModelDigest(contract.manifest) !== candidate.modelDigest
    )
      throw new ReleaseActivationError(
        "release_schema_changed",
        "Release candidate has been superseded by an application schema upgrade",
      );
    const [active] = await sql<{ values: PreparedRelease }[]>`
      select values from linchkit_native_records
      where scope=${packContractScope} and model=${activeModel} and id=${namespace}`;
    if (active?.values.generation === generation)
      return { status: "already_active" as const, active: active.values };
    if ((active?.values.generation ?? null) !== expectedGeneration)
      throw new ReleaseActivationError(
        "release_precondition_failed",
        "Active release changed; inspect its generation before retrying activation",
      );
    const values = JSON.stringify(candidate);
    await sql`insert into linchkit_native_records(scope,model,id,values)
      values(${packContractScope},${activeModel},${namespace},${values}::jsonb)
      on conflict(scope,model,id) do update set values=excluded.values`;
    return { status: "activated" as const, active: candidate };
  });
}
