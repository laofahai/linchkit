import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import { createInvestigationRunner, parseInvestigationRequest } from "./investigation";
import { createJobStore } from "./jobs";
import { createFindingProposals } from "./proposals";

const url = process.env.LINCHKIT_TEST_DATABASE_URL;
test.skipIf(!url)(
  "a verified finding becomes a durable, content-bound proposal with a target-specific human decision",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    const scope = crypto.randomUUID();
    const investigator = { scope, id: "analyst", kind: "agent" as const, grants: ["investigate"] };
    const reviewer = {
      scope,
      id: "owner",
      kind: "session" as const,
      grants: ["investigate", "review_host_proposal"],
    };
    const other = { ...reviewer, scope: crypto.randomUUID() };
    const proposal = {
      target: "host",
      resource: "workflow/check_carrier",
      baseRevision: "v4",
      kind: "configuration",
      diff: "required: false -> true",
      expected: "Dispatch with missing carrier is rejected.",
      evidenceIds: ["fixture-1"],
    };
    try {
      await migrateDatabase(db);
      const jobs = createJobStore(db.client);
      const service = createFindingProposals(db);
      const request = parseInvestigationRequest({
        question: "Review dispatch delays",
        source: "fixture",
        query: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z", limit: 10 },
      });
      const job = await jobs.enqueue({ organization: scope, key: "scan", request });
      await expect(service.propose(investigator, job.id, proposal)).rejects.toThrow(
        "finding_required",
      );
      const lease = await jobs.claim("worker", 5000);
      if (lease?.id !== job.id) throw new Error("Isolated job not leased");
      const result = await createInvestigationRunner(
        new Map([
          [
            "fixture",
            {
              async read() {
                return [
                  {
                    id: "fixture-1",
                    occurredAt: request.query.from,
                    summary: "Delayed confirmation",
                    recordRef: { reader: "read_category", id: 42 },
                  },
                ];
              },
            },
          ],
        ]),
        {
          async analyze({ observations }) {
            expect(observations[0]).not.toHaveProperty("recordRef");
            return {
              status: "finding",
              summary: "The reviewed dispatch confirmations were delayed.",
              evidenceIds: observations.map((item) => item.id),
            };
          },
        },
      )(scope, request, AbortSignal.timeout(2000));
      expect(await jobs.complete(job.id, lease.token, result)).toBe(true);
      await expect(
        service.propose(investigator, job.id, { ...proposal, evidenceIds: ["invented"] }),
      ).rejects.toThrow("unverified_evidence");
      await expect(service.propose(other, job.id, proposal)).rejects.toThrow("job_unavailable");
      const [one, two] = await Promise.all([
        service.propose(investigator, job.id, proposal),
        service.propose(reviewer, job.id, proposal),
      ]);
      expect(one).toEqual(two);
      expect(one).toMatchObject({
        status: "pending",
        decision: null,
        evidence: [{ id: "fixture-1", recordRef: { reader: "read_category", id: "42" } }],
      });
      const different = await service.propose(investigator, job.id, {
        ...proposal,
        baseRevision: "v5",
      });
      expect(different.id).not.toEqual(one.id);
      await expect(service.get(other, one.id)).rejects.toThrow("proposal_unavailable");
      await expect(service.list(other, job.id)).rejects.toThrow("job_unavailable");
      await expect(
        service.decide({ ...investigator, grants: reviewer.grants }, one.id, "approved"),
      ).rejects.toThrow("permission_denied");
      await expect(
        service.decide(
          { ...reviewer, grants: ["review_organization_proposal"] },
          one.id,
          "approved",
        ),
      ).rejects.toThrow("permission_denied");
      const [approved, rejected] = await Promise.allSettled([
        service.decide(reviewer, one.id, "approved"),
        service.decide(reviewer, one.id, "rejected"),
      ]);
      expect([approved.status, rejected.status].sort()).toEqual(["fulfilled", "rejected"]);
      const read = await createFindingProposals(db).get(reviewer, one.id);
      expect(read.evidence[0]?.recordRef).toEqual({ reader: "read_category", id: "42" });
      expect(read.decision?.actor).toBe(reviewer.id);
      expect(read.decision?.revision).toBe("v4");
      expect(await service.decide(reviewer, one.id, read.status)).toEqual(read);
      expect(await service.list(reviewer, job.id)).toEqual([different, read]);
      // A previously approved proposal stores only its original evidence snapshot.
      const legacyChange = { ...one.change, baseRevision: "v3" };
      const legacyContent = JSON.stringify({
        jobId: job.id,
        finding: result.summary,
        source: result.source,
        evidence: result.evidence.map(({ id, occurredAt, summary, reference }) => ({
          id,
          occurredAt,
          summary,
          reference,
        })),
        change: legacyChange,
      });
      const legacyId = `finding-${createHash("sha256")
        .update(JSON.stringify([scope, legacyContent]))
        .digest("hex")}`;
      await createRecordStore(db).create({
        scope,
        model: "linchkit:investigation-proposal:v1",
        id: legacyId,
        values: { jobId: job.id, content: legacyContent, proposedBy: investigator.id },
      });
      const legacyDecision = await service.decide(reviewer, legacyId, "approved");
      expect(await service.propose(investigator, job.id, legacyChange)).toEqual(legacyDecision);
      const noFinding = await jobs.enqueue({ organization: scope, key: "control", request });
      const control = await jobs.claim("worker", 5000);
      if (control?.id !== noFinding.id) throw new Error("Control job unavailable");
      await jobs.complete(control.id, control.token, {
        ...result,
        status: "no_finding",
        evidence: [],
      });
      await expect(service.propose(reviewer, control.id, proposal)).rejects.toThrow(
        "finding_required",
      );
    } finally {
      await db.close();
    }
  },
);
