import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createConfigurationService } from "./configuration";
import { createProposalFollowup } from "./followup";
import { parseInvestigationRequest } from "./investigation";
import { createJobStore } from "./jobs";
import { createFindingProposals } from "./proposals";

const url = process.env.LINCHKIT_TEST_DATABASE_URL;
test.skipIf(!url)(
  "approved delivery and independent outcome use immutable, scoped evidence",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const database = createDatabase(url);
    try {
      await migrateDatabase(database);
      const scope = crypto.randomUUID();
      const reader = { scope, id: "reviewer", kind: "session" as const, grants: ["investigate"] };
      const owner = {
        ...reader,
        id: "owner",
        grants: ["investigate", "review_organization_proposal", "apply_organization_configuration"],
      };
      const proposals = createFindingProposals(database);
      const configuration = {
        namespace: "demo",
        version: "1",
        resources: [{ resource: "limit", title: "Limit", initial: 1, minimum: 0, maximum: 10 }],
      };
      const config = createConfigurationService(database, configuration);
      const followup = createProposalFollowup(database, config);
      const jobs = createJobStore(database.client);
      async function sample(
        from: number,
        source: string,
        evidenceId: string,
        status: "finding" | "insufficient_evidence" = "finding",
        to = from + 1,
      ) {
        const query = {
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          limit: 5,
        };
        const request = parseInvestigationRequest({ query, source, question: "Review sample" });
        const job = await jobs.enqueue({ organization: scope, key: crypto.randomUUID(), request });
        const lease = await jobs.claim("review-test", 10000);
        if (lease?.id !== job.id) throw new Error("Isolated job not leased");
        await jobs.complete(job.id, lease.token, {
          source,
          query,
          status,
          summary: "Sample change",
          reviewedObservations: 1,
          evidence: [{ id: evidenceId, summary: "Sample change", occurredAt: query.from }],
        });
        return job;
      }
      const original = await sample(Date.now() - 5000, "receiving", "baseline-1");
      const change = {
        target: "organization",
        kind: "configuration",
        resource: "checklist",
        baseRevision: "v1",
        diff: "Add a verification field",
        expected: "Check completeness",
        evidenceIds: ["baseline-1"],
      };
      const proposal = await proposals.propose(reader, original.id, change);
      const delivery = { reference: "external-change-1", summary: "Updated checklist" };
      await expect(followup.deliver(owner, proposal.id, delivery)).rejects.toThrow(
        "approval_required",
      );
      await proposals.decide(owner, proposal.id, "approved");
      await expect(followup.deliver(reader, proposal.id, delivery)).rejects.toThrow(
        "permission_denied",
      );
      await expect(
        followup.deliver({ ...owner, kind: "agent" }, proposal.id, delivery),
      ).rejects.toThrow("permission_denied");
      const before = {
        jobId: original.id,
        assessment: "unchanged",
        note: "No material difference",
        evidenceIds: ["post-1"],
      };
      await expect(followup.review(reader, proposal.id, before)).rejects.toThrow(
        "delivery_required",
      );
      expect((await followup.get(owner, proposal.id)).canDeliver).toBe(true);
      const [v1, v2] = await Promise.all([
        followup.deliver(owner, proposal.id, delivery),
        followup.deliver(owner, proposal.id, delivery),
      ]);
      expect(v1).toEqual(v2);
      expect(v1.delivery).toMatchObject({ kind: "manual", ...delivery, actor: owner.id });
      expect(v1.canDeliver).toBe(false);
      expect(v1.canReview).toBe(false);
      expect((await followup.get(reader, proposal.id)).canReview).toBe(true);
      await expect(
        followup.deliver(owner, proposal.id, { ...delivery, summary: "Overwrite" }),
      ).rejects.toThrow("followup_conflict");
      await expect(
        followup.get({ ...reader, scope: crypto.randomUUID() }, proposal.id),
      ).rejects.toThrow("proposal_unavailable");
      await expect(followup.review(owner, proposal.id, before)).rejects.toThrow(
        "independent_reviewer_required",
      );
      await expect(followup.review(reader, proposal.id, before)).rejects.toThrow(
        "independent_sample_required",
      );
      const stale = await sample(Date.now() - 3000, "receiving", "post-1");
      await expect(
        followup.review(reader, proposal.id, { ...before, jobId: stale.id }),
      ).rejects.toThrow("independent_sample_required");
      if (!v1.delivery) throw new Error("Missing delivery receipt");
      await Bun.sleep(Math.max(0, Date.parse(v1.delivery.appliedAt) - Date.now() + 1));
      const unrelated = await sample(Date.now(), "other-source", "post-1");
      await expect(
        followup.review(reader, proposal.id, { ...before, jobId: unrelated.id }),
      ).rejects.toThrow("independent_sample_required");
      const copied = await sample(Date.now(), "receiving", "baseline-1");
      await expect(
        followup.review(reader, proposal.id, {
          ...before,
          jobId: copied.id,
          evidenceIds: ["baseline-1"],
        }),
      ).rejects.toThrow("unverified_evidence");
      const weak = await sample(Date.now(), "receiving", "post-1", "insufficient_evidence");
      await expect(
        followup.review(reader, proposal.id, { ...before, jobId: weak.id, assessment: "improved" }),
      ).rejects.toThrow("insufficient_evidence");
      await followup.review(reader, proposal.id, {
        ...before,
        jobId: weak.id,
        assessment: "inconclusive",
      });
      const repeated = await sample(Date.now(), "receiving", "post-1");
      await expect(
        followup.review(reader, proposal.id, { ...before, jobId: repeated.id }),
      ).rejects.toThrow("independent_sample_required");
      const post = await sample(Date.now(), "receiving", "post-2");
      const assessment = { ...before, jobId: post.id, evidenceIds: ["post-2"] };
      await expect(
        followup.review(reader, proposal.id, { ...assessment, evidenceIds: ["invented"] }),
      ).rejects.toThrow("unverified_evidence");
      const reviewed = await followup.review(reader, proposal.id, assessment);
      expect(reviewed.review).toMatchObject({ ...assessment, actor: reader.id });
      expect(reviewed.canReview).toBe(true);
      expect(reviewed.reviews.map((item) => item.assessment)).toEqual([
        "unchanged",
        "inconclusive",
      ]);
      expect(await followup.review(reader, proposal.id, assessment)).toEqual(reviewed);
      await expect(
        followup.review(reader, proposal.id, { ...assessment, assessment: "improved" }),
      ).rejects.toThrow("followup_conflict");
      const initial = await config.read(scope, "limit");
      const automatic = await proposals.propose(reader, original.id, {
        ...change,
        resource: "limit",
        baseRevision: initial.revision,
        operation: { type: "set_integer", before: 1, after: 2 },
      });
      await proposals.decide(owner, automatic.id, "approved");
      await expect(followup.deliver(owner, automatic.id, delivery)).rejects.toThrow(
        "automatic_receipt_required",
      );
      expect((await followup.get(owner, automatic.id)).canDeliver).toBe(false);
      const { receipt } = await config.apply(owner, automatic.id);
      expect((await followup.get(reader, automatic.id)).delivery).toMatchObject({
        kind: "configuration",
        actor: owner.id,
        appliedAt: receipt.appliedAt,
        reference: receipt.revision,
      });
      const appliedAt = Date.parse(receipt.appliedAt);
      const after = (job: Awaited<ReturnType<typeof sample>>, evidenceId: string) => ({
        ...before,
        assessment: "improved",
        jobId: job.id,
        evidenceIds: [evidenceId],
      });
      await Bun.sleep(Math.max(0, appliedAt + 12 - Date.now()));
      const early = await sample(appliedAt + 1, "receiving", "a-early");
      const recorded = after(early, "a-early");
      await followup.review(reader, automatic.id, recorded);

      const upgraded = createConfigurationService(database, { ...configuration, version: "2" });
      const current = await upgraded.read(scope, "limit");
      expect(current.revision).not.toBe(receipt.revision);
      const successor = await proposals.propose(reader, original.id, {
        ...change,
        resource: "limit",
        baseRevision: current.revision,
        operation: { type: "set_integer", before: 2, after: 3 },
      });
      await proposals.decide(owner, successor.id, "approved");
      const { receipt: replacement } = await upgraded.apply(owner, successor.id);
      const replacedAt = Date.parse(replacement.appliedAt);
      await Bun.sleep(Math.max(0, replacedAt + 10 - Date.now()));

      const crossed = await sample(
        appliedAt + 7,
        "receiving",
        "across-replacement",
        "finding",
        replacedAt + 1,
      );
      const late = await sample(replacedAt + 3, "receiving", "b-only");
      for (const [job, evidence] of [
        [crossed, "across-replacement"],
        [late, "b-only"],
      ] as const) {
        await expect(followup.review(reader, automatic.id, after(job, evidence))).rejects.toThrow(
          "sample_outside_configuration_window",
        );
      }
      const validHistorical = await sample(appliedAt + 5, "receiving", "a-later");
      await followup.review(reader, automatic.id, after(validHistorical, "a-later"));
      expect((await followup.review(reader, automatic.id, recorded)).reviews).toHaveLength(2);
      await followup.review(reader, successor.id, after(late, "b-only"));
    } finally {
      await database.close();
    }
  },
);
