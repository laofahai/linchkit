import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import {
  createInvestigationRunner,
  type InvestigationAgent,
  observation,
  parseInvestigationRequest,
} from "./investigation";
import { fileObservationSource, sdkInvestigationAgent } from "./providers";

const request = parseInvestigationRequest({
  question: "What changed in dispatch timing?",
  source: "file",
  query: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z", limit: 1 },
});
const signal = new AbortController().signal;
const occurredAt = "2025-01-01T13:00:00.000Z";

test("the AI SDK uses only eligible observations and evidence IDs are verified", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lk-observations-"));
  try {
    const path = join(directory, "summaries.json");
    await Bun.write(
      path,
      JSON.stringify([
        {
          organization: "org-a",
          id: "mine",
          occurredAt,
          summary: "Approvals increased by five hours",
        },
        { organization: "org-b", id: "other", occurredAt, summary: "Other organization" },
        {
          organization: "org-a",
          id: "until-boundary",
          occurredAt: request.query.to,
          summary: "Outside the investigation window",
        },
      ]),
    );
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt, maxOutputTokens }) => {
        expect(maxOutputTokens).toBe(1500);
        expect(JSON.stringify(prompt)).toContain("Approvals increased by five hours");
        expect(JSON.stringify(prompt)).not.toContain("Other organization");
        expect(JSON.stringify(prompt)).not.toContain("until-boundary");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "finding",
                summary: "Approval time increased",
                evidenceIds: ["mine"],
              }),
            },
          ],
          finishReason: { unified: "stop", raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 20, text: 20, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });
    const sources = new Map([["file", fileObservationSource(path)]]);
    const investigate = createInvestigationRunner(sources, sdkInvestigationAgent(model));
    await expect(investigate("org-a", request, signal)).resolves.toMatchObject({
      status: "finding",
      reviewedObservations: 1,
      evidence: [{ id: "mine", occurredAt }],
    });
    const badAgent: InvestigationAgent = {
      async analyze() {
        return { status: "finding", summary: "Unverified result", evidenceIds: ["other"] };
      },
    };
    await expect(
      createInvestigationRunner(sources, badAgent)("org-a", request, signal),
    ).rejects.toMatchObject({
      code: "invalid_agent_result",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an empty observation window need not call the model", async () => {
  const investigate = createInvestigationRunner(
    new Map([
      [
        "file",
        {
          async read() {
            return [];
          },
        },
      ],
    ]),
    {
      async analyze() {
        throw new Error("Should not run");
      },
    },
  );
  await expect(investigate("org-a", request, signal)).resolves.toMatchObject({
    status: "insufficient_evidence",
    evidence: [],
  });
  await expect(
    investigate("org-a", { ...request, source: "unknown" }, signal),
  ).rejects.toMatchObject({ code: "source_unavailable" });
});

test("business evidence accepts native UUIDs and canonical host integers without accepting arbitrary links", () => {
  const item = { id: "fact-1", occurredAt, summary: "Review took five days" };
  const ref = (id: unknown, reader = "read_category") =>
    observation.safeParse({ ...item, recordRef: { reader, id } });
  const uuid = crypto.randomUUID();
  for (const id of [uuid, 1, 4321, "4321", Number.MAX_SAFE_INTEGER]) {
    expect(ref(id).data?.recordRef?.id).toBe(String(id));
  }
  for (const id of [
    0,
    -1,
    1.5,
    "01",
    "+1",
    "1e2",
    " 1",
    "../42",
    "https://example.test",
    Number.MAX_SAFE_INTEGER + 1,
    "9007199254740992",
  ]) {
    expect(ref(id).success).toBe(false);
  }
  expect(ref(1, "https://example.test/").success).toBe(false);
});
