import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { IdentityActor } from "../identity";
import type { Database } from "../storage/database";
import { createRecordStore, type StoredRecord } from "../storage/records";
import { decisions, nativeRecords } from "../storage/schema";
import type { createConfigurationService } from "./configuration";
import { createJobStore } from "./jobs";
import { createFindingProposals, type FindingProposal, ProposalError } from "./proposals";

const deliveryModel = "linchkit:proposal-delivery:v1";
const reviewModel = "linchkit:proposal-outcome:v1";
const description = z.string().trim().min(1);
const manualInput = z.strictObject({
  summary: description.max(2000),
  reference: description.max(500),
});
const outcomeInput = z.strictObject({
  jobId: z.uuid(),
  assessment: z.enum(["improved", "unchanged", "worse", "inconclusive"]),
  note: description.max(2000),
  evidenceIds: z.array(description.max(120)).min(1).max(100),
});
type Delivery = z.infer<typeof manualInput> & {
  kind: "configuration" | "manual";
  actor: string;
  appliedAt: string;
};
type Review = z.infer<typeof outcomeInput> & {
  actor: string;
  reviewedAt: string;
  windowFrom: string;
  windowTo: string;
};
type Actor = Pick<IdentityActor, "kind" | "id" | "scope" | "grants">;
type ConfigurationEvidence = Pick<
  ReturnType<typeof createConfigurationService>,
  "receipt" | "includesSample"
>;

function content(row: StoredRecord) {
  if (typeof row.values.content !== "string" || typeof row.values.actor !== "string") {
    throw new Error("Invalid proposal follow-up record");
  }
  return { value: JSON.parse(row.values.content), actor: row.values.actor };
}

export function createProposalFollowup(database: Database, configuration: ConfigurationEvidence) {
  const records = createRecordStore(database);
  const proposals = createFindingProposals(database);
  const jobs = createJobStore(database.client);

  async function deliveryFor(scope: string, proposal: FindingProposal): Promise<Delivery | null> {
    if (proposal.change.operation) {
      const receipt = await configuration.receipt(scope, proposal.id);
      return (
        receipt && {
          kind: "configuration",
          summary: `${receipt.resource}: ${receipt.before} → ${receipt.after}`,
          reference: receipt.revision,
          actor: receipt.actor,
          appliedAt: receipt.appliedAt,
        }
      );
    }
    const row = await records.read({ scope, model: deliveryModel, id: proposal.id });
    if (!row) return null;
    const { value, actor } = content(row);
    return {
      ...manualInput.parse(value),
      kind: "manual",
      actor,
      appliedAt: row.createdAt.toISOString(),
    };
  }

  function reviewKey(scope: string, proposalId: string) {
    return and(
      eq(nativeRecords.scope, scope),
      eq(nativeRecords.model, `${reviewModel}:${proposalId}`),
    );
  }
  function reviewFrom(row: StoredRecord): Review {
    const { value, actor } = content(row);
    const { windowFrom, windowTo } = row.values;
    if (typeof windowFrom !== "string" || typeof windowTo !== "string")
      throw new Error("Missing follow-up window");
    return {
      ...outcomeInput.parse(value),
      actor,
      reviewedAt: row.createdAt.toISOString(),
      windowFrom,
      windowTo,
    };
  }

  async function status(actor: Actor, proposal: FindingProposal) {
    const [delivery, rows] = await Promise.all([
      deliveryFor(actor.scope, proposal),
      database.orm.select().from(nativeRecords).where(reviewKey(actor.scope, proposal.id)),
    ]);
    const reviews = rows.map(reviewFrom).sort((a, b) => b.windowTo.localeCompare(a.windowTo));
    const review = reviews[0] ?? null;
    const approvedSession = proposal.status === "approved" && actor.kind === "session";
    const canDeliver =
      approvedSession &&
      !proposal.change.operation &&
      !delivery &&
      actor.grants.includes(`review_${proposal.change.target}_proposal`);
    const canReview = approvedSession && !!delivery && delivery.actor !== actor.id;
    return { delivery, review, reviews, canDeliver, canReview };
  }

  async function get(actor: Actor, id: string) {
    return status(actor, await proposals.get(actor, id));
  }

  async function save(actor: Actor, model: string, id: string, value: object) {
    const saved = await records.create({
      scope: actor.scope,
      model,
      id,
      values: { content: JSON.stringify(value), actor: actor.id },
    });
    if ("conflict" in saved) throw new ProposalError(409, "followup_conflict");
  }

  async function deliver(actor: Actor, id: string, input: unknown) {
    const proposal = await proposals.get(actor, id);
    if (
      actor.kind !== "session" ||
      !actor.grants.includes(`review_${proposal.change.target}_proposal`)
    ) {
      throw new ProposalError(403, "permission_denied");
    }
    if (proposal.status !== "approved") throw new ProposalError(409, "approval_required");
    if (proposal.change.operation) throw new ProposalError(409, "automatic_receipt_required");
    const parsed = manualInput.safeParse(input);
    if (!parsed.success) throw new ProposalError(400, "invalid_delivery");
    await save(actor, deliveryModel, id, parsed.data);
    return status(actor, proposal);
  }

  async function review(actor: Actor, id: string, input: unknown) {
    if (actor.kind !== "session") throw new ProposalError(403, "permission_denied");
    const proposal = await proposals.get(actor, id);
    if (proposal.status !== "approved") throw new ProposalError(409, "approval_required");
    const receipt = await deliveryFor(actor.scope, proposal);
    if (!receipt) throw new ProposalError(409, "delivery_required");
    if (receipt.actor === actor.id) throw new ProposalError(403, "independent_reviewer_required");
    const parsed = outcomeInput.safeParse(input);
    if (!parsed.success) throw new ProposalError(400, "invalid_outcome");
    const outcome = parsed.data;
    const job = await jobs.get(actor.scope, outcome.jobId);
    const result = job?.result;
    if (
      !job ||
      job.id === proposal.jobId ||
      job.status !== "succeeded" ||
      !result ||
      result.source !== proposal.source ||
      job.request.source !== proposal.source ||
      Date.parse(job.request.query.from) < Date.parse(receipt.appliedAt) ||
      Date.parse(job.request.query.to) > Date.now()
    )
      throw new ProposalError(409, "independent_sample_required");
    if (result.status === "insufficient_evidence" && outcome.assessment !== "inconclusive") {
      throw new ProposalError(409, "insufficient_evidence");
    }
    const baseline = new Set(proposal.evidence.map((item) => item.id));
    const eligible = new Set(
      result.evidence
        .filter(
          (item) =>
            !baseline.has(item.id) &&
            Date.parse(item.occurredAt) >= Date.parse(job.request.query.from) &&
            Date.parse(item.occurredAt) < Date.parse(job.request.query.to),
        )
        .map((item) => item.id),
    );
    outcome.evidenceIds = [...new Set(outcome.evidenceIds)].sort();
    if (outcome.evidenceIds.some((item) => !eligible.has(item))) {
      throw new ProposalError(400, "unverified_evidence");
    }
    const serialized = JSON.stringify(outcome);
    const { from, to } = job.request.query;
    await database.orm.transaction(async (tx) => {
      // Serialize all sample admissions for the same approved proposal.
      const [approved] = await tx
        .select({ proposal: decisions.proposal })
        .from(decisions)
        .where(and(eq(decisions.scope, actor.scope), eq(decisions.proposal, id)))
        .for("update");
      if (!approved) throw new ProposalError(409, "approval_required");
      const previous = await tx.select().from(nativeRecords).where(reviewKey(actor.scope, id));
      const existing = previous.find((row) => row.id === job.id);
      if (existing) {
        if (existing.values.actor !== actor.id || existing.values.content !== serialized)
          throw new ProposalError(409, "followup_conflict");
        return;
      }
      if (
        receipt.kind === "configuration" &&
        !(await configuration.includesSample(tx, {
          scope: actor.scope,
          proposalId: id,
          resource: proposal.change.resource,
          from,
          to,
        }))
      ) {
        throw new ProposalError(409, "sample_outside_configuration_window");
      }
      const selected = new Set(outcome.evidenceIds);
      for (const row of previous) {
        const prior = reviewFrom(row);
        if (from < prior.windowTo || prior.evidenceIds.some((item) => selected.has(item)))
          throw new ProposalError(409, "independent_sample_required");
      }
      await tx.insert(nativeRecords).values({
        scope: actor.scope,
        model: `${reviewModel}:${id}`,
        id: job.id,
        values: { actor: actor.id, content: serialized, windowFrom: from, windowTo: to },
      });
    });
    return status(actor, proposal);
  }

  return { get, deliver, review };
}
