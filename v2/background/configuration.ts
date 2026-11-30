import { createHash } from "node:crypto";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { IntegerConfiguration } from "../core";
import type { IdentityActor } from "../identity";
import type { Database } from "../storage/database";
import { nativeRecords } from "../storage/schema";
import { createFindingProposals, ProposalError } from "./proposals";

export type { IntegerConfiguration } from "../core";

interface ConfigurationEnvironment {
  namespace: string;
  version: string;
  resources: readonly IntegerConfiguration[];
}

const storedSetting = z.strictObject({ value: z.number().int(), lastProposal: z.string() });
const storedReceipt = z.strictObject({
  proposalId: z.string(),
  resource: z.string(),
  before: z.number().int(),
  after: z.number().int(),
  baseRevision: z.string(),
  revision: z.string(),
  actor: z.string(),
});
export type ConfigurationReceipt = z.infer<typeof storedReceipt> & { appliedAt: string };

function match(scope: string, model: string, id: string) {
  return and(
    eq(nativeRecords.scope, scope),
    eq(nativeRecords.model, model),
    eq(nativeRecords.id, id),
  );
}

function receiptFrom(row: typeof nativeRecords.$inferSelect): ConfigurationReceipt {
  return { ...storedReceipt.parse(row.values), appliedAt: row.createdAt.toISOString() };
}

export function createConfigurationService(
  database: Database,
  environment: ConfigurationEnvironment,
) {
  const { namespace, version, resources } = environment;
  const settingsModel = `linchkit:configuration:v1:${namespace}`;
  const receiptsModel = `linchkit:configuration-receipt:v1:${namespace}`;
  const replacementsModel = `linchkit:configuration-replacement:v1:${namespace}`;
  const definitions = new Map(resources.map((definition) => [definition.resource, definition]));
  if (
    !namespace.trim() ||
    !version.trim() ||
    resources.length !== definitions.size ||
    resources.some(
      (d) =>
        !d.resource.trim() ||
        !d.title.trim() ||
        ![d.initial, d.minimum, d.maximum].every(Number.isSafeInteger) ||
        d.initial < d.minimum ||
        d.initial > d.maximum,
    )
  ) {
    throw new Error("Invalid integer configuration definitions");
  }
  const proposals = createFindingProposals(database);

  function definitionFor(resource: string) {
    const definition = definitions.get(resource);
    if (!definition) throw new ProposalError(404, "configuration_unavailable");
    return definition;
  }
  function snapshot(d: IntegerConfiguration, value: number, lastProposal: string) {
    if (value < d.minimum || value > d.maximum)
      throw new ProposalError(409, "configuration_incompatible");
    // A baseline is valid for exactly this declaration and configuration history.
    const signature = JSON.stringify([
      namespace,
      version,
      d.resource,
      d.initial,
      d.minimum,
      d.maximum,
      lastProposal,
    ]);
    return {
      resource: d.resource,
      value,
      revision: `cfg-${createHash("sha256").update(signature).digest("hex")}`,
    };
  }
  async function read(scope: string, resource: string) {
    const d = definitionFor(resource);
    const [row] = await database.orm
      .select()
      .from(nativeRecords)
      .where(match(scope, settingsModel, resource))
      .limit(1);
    const current = row ? storedSetting.parse(row.values) : { value: d.initial, lastProposal: "" };
    return snapshot(d, current.value, current.lastProposal);
  }
  async function receipt(scope: string, proposalId: string) {
    const [row] = await database.orm
      .select()
      .from(nativeRecords)
      .where(match(scope, receiptsModel, proposalId))
      .limit(1);
    return row ? receiptFrom(row) : null;
  }
  async function includesSample(
    tx: Pick<Database["orm"], "select">,
    sample: { scope: string; proposalId: string; resource: string; from: string; to: string },
  ) {
    const { scope, proposalId, resource, from, to } = sample;
    // Serialize sample admission with writes to this exact setting, including across releases.
    const [setting] = await tx
      .select({ values: nativeRecords.values })
      .from(nativeRecords)
      .where(match(scope, settingsModel, resource))
      .for("share");
    if (!setting) return false;
    const resourceValue = sql<string>`${nativeRecords.values}->>'resource'`;
    const [anchor] = await tx
      .select({
        revision: sql<string>`${nativeRecords.values}->>'revision'`,
      })
      .from(nativeRecords)
      .where(
        and(
          match(scope, receiptsModel, proposalId),
          eq(resourceValue, resource),
          sql`${from}::timestamptz >= ${nativeRecords.createdAt}`,
          sql`${to}::timestamptz <= clock_timestamp()`,
        ),
      )
      .limit(1);
    if (!anchor) return false;
    if (storedSetting.parse(setting.values).lastProposal === proposalId) return true;
    const [link] = await tx
      .select({ proposal: sql<string>`${nativeRecords.values}->>'proposalId'` })
      .from(nativeRecords)
      .where(match(scope, replacementsModel, proposalId))
      .limit(1);
    // Historical receipts have a causal link when the successor used the same baseline
    // hash. Without a link, receipt timestamps alone cannot establish a safe upper bound.
    const [replacement] = await tx
      .select({ endsInTime: sql<boolean>`${to}::timestamptz <= ${nativeRecords.createdAt}` })
      .from(nativeRecords)
      .where(
        and(
          eq(nativeRecords.scope, scope),
          eq(nativeRecords.model, receiptsModel),
          ne(nativeRecords.id, proposalId),
          eq(resourceValue, resource),
          link
            ? eq(nativeRecords.id, link.proposal)
            : sql`${nativeRecords.values}->>'baseRevision' = ${anchor.revision}`,
        ),
      )
      .orderBy(asc(nativeRecords.createdAt))
      .limit(1);
    return replacement?.endsInTime === true;
  }
  async function apply(
    actor: Pick<IdentityActor, "id" | "kind" | "grants" | "scope">,
    proposalId: string,
  ) {
    if (actor.kind !== "session" || !actor.grants.includes("apply_organization_configuration")) {
      throw new ProposalError(403, "permission_denied");
    }
    const proposal = await proposals.get(actor, proposalId);
    if (proposal.status !== "approved") throw new ProposalError(409, "approval_required");
    const { target, kind, operation, resource, baseRevision } = proposal.change;
    if (
      target !== "organization" ||
      kind !== "configuration" ||
      operation?.type !== "set_integer"
    ) {
      throw new ProposalError(409, "no_executable_change");
    }
    const d = definitionFor(resource);
    const { scope } = actor;
    return database.orm.transaction(async (tx) => {
      // Materialize the package default so concurrent first writes serialize on the same row.
      await tx
        .insert(nativeRecords)
        .values({
          scope,
          model: settingsModel,
          id: resource,
          values: { value: d.initial, lastProposal: "" },
        })
        .onConflictDoNothing();
      const key = match(scope, settingsModel, resource);
      const [row] = await tx.select().from(nativeRecords).where(key).for("update");
      if (!row) throw new Error("Configuration row is missing");
      const setting = storedSetting.parse(row.values);
      const current = snapshot(d, setting.value, setting.lastProposal);
      const [prior] = await tx
        .select()
        .from(nativeRecords)
        .where(match(scope, receiptsModel, proposalId))
        .limit(1);
      if (prior) return { receipt: receiptFrom(prior), current };
      if (current.revision !== baseRevision || current.value !== operation.before) {
        throw new ProposalError(409, "configuration_baseline_changed");
      }
      if (operation.after < d.minimum || operation.after > d.maximum) {
        throw new ProposalError(400, "configuration_out_of_range");
      }
      const [updated] = await tx
        .update(nativeRecords)
        .set({
          values: { value: operation.after, lastProposal: proposalId },
        })
        .where(key)
        .returning();
      if (!updated) throw new Error("Configuration write failed");
      const saved = storedSetting.parse(updated.values);
      const active = snapshot(d, saved.value, saved.lastProposal);
      const [recorded] = await tx
        .insert(nativeRecords)
        .values({
          scope,
          model: receiptsModel,
          id: proposalId,
          createdAt: sql`clock_timestamp()`,
          values: {
            proposalId,
            resource,
            before: current.value,
            after: active.value,
            baseRevision,
            revision: active.revision,
            actor: actor.id,
          },
        })
        .returning();
      if (!recorded) throw new Error("Configuration receipt is missing");
      if (setting.lastProposal) {
        await tx.insert(nativeRecords).values({
          scope,
          model: replacementsModel,
          id: setting.lastProposal,
          values: { proposalId },
        });
      }
      return { receipt: receiptFrom(recorded), current: active };
    });
  }
  return { read, receipt, apply, includesSample };
}
