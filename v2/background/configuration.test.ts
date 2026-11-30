import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createConfigurationService } from "./configuration";
import { createJobStore } from "./jobs";
import { createFindingProposals } from "./proposals";

const databaseUrl = process.env.LINCHKIT_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "only the approved typed change updates a tenant setting and creates one durable receipt",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated PostgreSQL is required");
    const database = createDatabase(databaseUrl);
    const scope = crypto.randomUUID();
    const grants = [
      "investigate",
      "review_organization_proposal",
      "apply_organization_configuration",
    ];
    const reviewer = { id: "owner", kind: "session" as const, scope, grants };
    const resource = "review.hours";
    const pack = {
      namespace: "approvals",
      version: "1",
      resources: [{ resource, title: "Review hours", minimum: 0, maximum: 168, initial: 0 }],
    };
    const source = "test";
    try {
      await migrateDatabase(database);
      const jobs = createJobStore(database.client);
      const query = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z", limit: 1 };
      const job = await jobs.enqueue({
        organization: scope,
        key: "test",
        request: { source, question: "Review waits", query },
      });
      const lease = await jobs.claim("test-worker", 10000);
      if (lease?.id !== job.id) throw new Error("Dedicated test queue required");
      await jobs.complete(job.id, lease.token, {
        source,
        query,
        status: "finding",
        summary: "Test wait",
        reviewedObservations: 1,
        evidence: [{ id: "sample", occurredAt: query.from, summary: "Test record" }],
      });
      const proposals = createFindingProposals(database);
      const service = createConfigurationService(database, pack);
      const initial = await service.read(scope, resource);
      const change = {
        target: "organization",
        kind: "configuration",
        resource,
        baseRevision: initial.revision,
        diff: "Change wait threshold",
        expected: "Application uses the approved threshold",
        evidenceIds: ["sample"],
      };
      const plain = await proposals.propose(reviewer, job.id, change);
      await proposals.decide(reviewer, plain.id, "approved");
      await expect(service.apply(reviewer, plain.id)).rejects.toThrow("no_executable_change");

      function propose(after: number, before = 0, baseRevision = initial.revision) {
        return proposals.propose(reviewer, job.id, {
          ...change,
          baseRevision,
          operation: { type: "set_integer", before, after },
        });
      }
      const first = await propose(24);
      await expect(service.apply(reviewer, first.id)).rejects.toThrow("approval_required");
      const denied = await propose(60);
      await proposals.decide(reviewer, denied.id, "rejected");
      await expect(service.apply(reviewer, denied.id)).rejects.toThrow("approval_required");
      await proposals.decide(reviewer, first.id, "approved");
      for (const actor of [
        { ...reviewer, kind: "agent" as const },
        { ...reviewer, grants: ["investigate"] },
      ]) {
        await expect(service.apply(actor, first.id)).rejects.toThrow("permission_denied");
      }
      const otherOrg = { ...reviewer, scope: crypto.randomUUID() };
      await expect(service.apply(otherOrg, first.id)).rejects.toThrow("proposal_unavailable");
      const wrongPack = createConfigurationService(database, { ...pack, namespace: "other" });
      await expect(wrongPack.apply(reviewer, first.id)).rejects.toThrow(
        "configuration_baseline_changed",
      );
      const upgraded = createConfigurationService(database, { ...pack, version: "2" });
      await expect(upgraded.apply(reviewer, first.id)).rejects.toThrow(
        "configuration_baseline_changed",
      );
      const uninstalled = createConfigurationService(database, { ...pack, resources: [] });
      await expect(uninstalled.apply(reviewer, first.id)).rejects.toThrow(
        "configuration_unavailable",
      );
      const outside = await propose(10000);
      await proposals.decide(reviewer, outside.id, "approved");
      await expect(service.apply(reviewer, outside.id)).rejects.toThrow(
        "configuration_out_of_range",
      );
      expect(await service.receipt(scope, outside.id)).toBeNull();
      expect(await service.read(scope, resource)).toEqual(initial);

      const second = await propose(48);
      await proposals.decide(reviewer, second.id, "approved");
      const outcomes = await Promise.allSettled([
        service.apply(reviewer, first.id),
        service.apply(reviewer, second.id),
      ]);
      expect(outcomes.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const winner = outcomes.find((r) => r.status === "fulfilled");
      if (winner?.status !== "fulfilled") throw new Error("No change was applied");
      const { receipt, current } = winner.value;
      const loser = first.id === receipt.proposalId ? second : first;
      await expect(service.apply(reviewer, loser.id)).rejects.toThrow(
        "configuration_baseline_changed",
      );
      expect(await service.receipt(scope, loser.id)).toBeNull();
      expect(await service.receipt(scope, receipt.proposalId)).toEqual(receipt);
      expect(receipt).toMatchObject({
        resource,
        before: 0,
        after: current.value,
        actor: reviewer.id,
      });
      expect(await service.read(otherOrg.scope, resource)).toEqual(initial);
      expect(await service.receipt(otherOrg.scope, receipt.proposalId)).toBeNull();
      const wrongBefore = await propose(12, 5, current.revision);
      await proposals.decide(reviewer, wrongBefore.id, "approved");
      await expect(service.apply(reviewer, wrongBefore.id)).rejects.toThrow(
        "configuration_baseline_changed",
      );

      const later = await propose(8, current.value, current.revision);
      await proposals.decide(reviewer, later.id, "approved");
      const [a, b] = await Promise.all([
        service.apply(reviewer, later.id),
        service.apply(reviewer, later.id),
      ]);
      expect(a).toEqual(b);
      expect(a.current.value).toBe(8);
      const reopened = createConfigurationService(database, pack);
      expect(await reopened.apply(reviewer, receipt.proposalId)).toEqual({
        receipt,
        current: a.current,
      });
      expect(await reopened.read(scope, resource)).toEqual(a.current);
    } finally {
      await database.close();
    }
  },
);
