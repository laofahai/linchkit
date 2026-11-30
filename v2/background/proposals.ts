import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { IdentityActor } from "../identity";
import type { Database } from "../storage/database";
import { createDecisionStore, type DecisionRecord } from "../storage/decisions";
import { createRecordStore, type StoredRecord } from "../storage/records";
import { decisions as decisionTable, nativeRecords } from "../storage/schema";
import type { Observation } from "./investigation";
import { createJobStore } from "./jobs";

const proposalModel = "linchkit:investigation-proposal:v1";
const proposalIdPattern = /^finding-[a-f0-9]{64}$/;
const description = z.string().trim().min(1);
const changeSchema = z
  .strictObject({
    target: z.enum(["host", "organization", "linchkit"]),
    resource: description.max(500),
    baseRevision: description.max(500),
    kind: z.enum(["code", "configuration", "data"]),
    diff: z
      .string()
      .max(16000)
      .refine((s) => s.trim().length > 0),
    expected: description.max(2000),
    evidenceIds: z.array(description.max(120)).min(1).max(100),
    operation: z
      .strictObject({
        type: z.literal("set_integer"),
        before: z.number().int(),
        after: z.number().int(),
      })
      .optional(),
  })
  .refine(
    ({ target, kind, operation }) =>
      !operation ||
      (target === "organization" &&
        kind === "configuration" &&
        operation.before !== operation.after),
  );

type Change = z.infer<typeof changeSchema>;
type ReviewActor = Pick<IdentityActor, "scope" | "id" | "kind" | "grants">;

interface ProposalContent {
  jobId: string;
  finding: string;
  source: string;
  evidence: Observation[];
  change: Change;
}

export interface FindingProposal extends ProposalContent {
  id: string;
  proposedBy: string;
  createdAt: Date;
  status: "pending" | "approved" | "rejected";
  decision: DecisionRecord | null;
}

export class ProposalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function createFindingProposals(database: Database) {
  const jobs = createJobStore(database.client);
  const records = createRecordStore(database);
  const decisions = createDecisionStore(database);

  function requireInvestigator(actor: ReviewActor) {
    if (!actor.grants.includes("investigate")) throw new ProposalError(403, "permission_denied");
  }

  function unpack(row: StoredRecord, decision: DecisionRecord | null): FindingProposal {
    const { content, proposedBy } = row.values;
    if (typeof content !== "string" || typeof proposedBy !== "string")
      throw new Error("Invalid stored finding proposal");
    return {
      ...(JSON.parse(content) as ProposalContent),
      id: row.id,
      proposedBy,
      createdAt: row.createdAt,
      decision,
      status: decision?.decision ?? "pending",
    };
  }

  async function load(scope: string, id: string) {
    const row =
      proposalIdPattern.test(id) && (await records.read({ scope, model: proposalModel, id }));
    if (!row) throw new ProposalError(404, "proposal_unavailable");
    return unpack(row, await decisions.read(scope, id));
  }

  async function propose(actor: ReviewActor, jobId: string, input: unknown) {
    requireInvestigator(actor);
    const parsed = changeSchema.safeParse(input);
    if (!parsed.success) throw new ProposalError(400, "invalid_proposal");
    const change = parsed.data;
    const job = await jobs.get(actor.scope, jobId);
    if (!job) throw new ProposalError(404, "job_unavailable");
    const result = job.result;
    if (job.status !== "succeeded" || result?.status !== "finding")
      throw new ProposalError(409, "finding_required");
    change.evidenceIds = [...new Set(change.evidenceIds)].sort();
    const observed = new Map(result.evidence.map((e) => [e.id, e]));
    const evidence = change.evidenceIds.map((id) => {
      const item = observed.get(id);
      if (!item) throw new ProposalError(400, "unverified_evidence");
      return {
        id: item.id,
        occurredAt: item.occurredAt,
        summary: item.summary,
        reference: item.reference,
        recordRef: item.recordRef,
      };
    });
    const snapshot = {
      jobId: job.id,
      finding: result.summary,
      source: result.source,
      evidence,
      change,
    } satisfies ProposalContent;
    const content = JSON.stringify(snapshot);
    // The locator comes from the same immutable job evidence. Keep the original identity
    // of proposals created before locators were included, including their recorded decisions.
    const identityContent = JSON.stringify(snapshot, (key, value) =>
      key === "recordRef" ? undefined : value,
    );
    const hash = createHash("sha256")
      .update(JSON.stringify([actor.scope, identityContent]))
      .digest("hex");
    const id = `finding-${hash}`;
    const key = { scope: actor.scope, model: proposalModel, id };
    const created = await records.create({
      ...key,
      values: { jobId: job.id, content, proposedBy: actor.id },
    });
    // Independent contributors may concurrently submit the same evidence and exact change.
    const row = "conflict" in created ? await records.read(key) : created;
    if (!row || (row.values.content !== content && row.values.content !== identityContent))
      throw new Error("Finding proposal content mismatch");
    return unpack(row, await decisions.read(actor.scope, id));
  }

  async function list(actor: ReviewActor, jobId: string): Promise<FindingProposal[]> {
    requireInvestigator(actor);
    const job = await jobs.get(actor.scope, jobId);
    if (!job) throw new ProposalError(404, "job_unavailable");
    const rows = await database.orm
      .select({ record: nativeRecords, decision: decisionTable })
      .from(nativeRecords)
      .leftJoin(
        decisionTable,
        and(
          eq(decisionTable.scope, nativeRecords.scope),
          eq(decisionTable.proposal, nativeRecords.id),
        ),
      )
      .where(
        and(
          eq(nativeRecords.scope, actor.scope),
          eq(nativeRecords.model, proposalModel),
          sql`${nativeRecords.values} ->> 'jobId' = ${job.id}`,
        ),
      )
      .orderBy(desc(nativeRecords.createdAt), desc(nativeRecords.id))
      .limit(100);
    return rows.map((row) => unpack(row.record, row.decision));
  }

  async function get(actor: ReviewActor, id: string) {
    requireInvestigator(actor);
    return load(actor.scope, id);
  }

  async function decide(
    actor: ReviewActor,
    id: string,
    decision: unknown,
  ): Promise<FindingProposal> {
    if (
      actor.kind !== "session" ||
      !actor.grants.some((grant) =>
        [
          "review_host_proposal",
          "review_organization_proposal",
          "review_linchkit_proposal",
        ].includes(grant),
      )
    )
      throw new ProposalError(403, "permission_denied");
    if (decision !== "approved" && decision !== "rejected")
      throw new ProposalError(400, "invalid_decision");
    const proposal = await load(actor.scope, id);
    if (!actor.grants.includes(`review_${proposal.change.target}_proposal`))
      throw new ProposalError(403, "permission_denied");
    const recorded = await decisions.decide({
      scope: actor.scope,
      proposal: id,
      actor: actor.id,
      revision: proposal.change.baseRevision,
      decision,
    });
    if (recorded.decision !== decision) throw new ProposalError(409, "decision_conflict");
    return { ...proposal, status: recorded.decision, decision: recorded };
  }

  return { propose, get, list, decide };
}
