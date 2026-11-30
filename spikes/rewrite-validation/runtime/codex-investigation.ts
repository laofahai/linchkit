import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInvestigationRunner,
  type InvestigationAgent,
  investigationAnswer,
  type Observation,
} from "../../../v2/background/investigation";

const schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["finding", "no_finding", "insufficient_evidence"] },
    summary: { type: "string" },
    evidenceIds: { type: "array", items: { type: "string" } },
  },
  required: ["status", "summary", "evidenceIds"],
};

// Local opt-in probe. Uses the official Codex client and only synthetic observations.
export const codexInvestigationAgent: InvestigationAgent = {
  async analyze({ question, observations, signal }) {
    const dir = await mkdtemp(join(tmpdir(), "linchkit-codex-"));
    try {
      const schemaPath = join(dir, "answer.schema.json");
      const resultPath = join(dir, "answer.json");
      const workspace = join(dir, "empty");
      await Bun.write(schemaPath, JSON.stringify(schema));
      await mkdir(workspace);
      const prompt = [
        "Review the supplied synthetic observations. Use only the supplied data. Use no tools or filesystem access.",
        "Decide whether there is evidence of a recurring issue worth investigating; use no_finding if there is none.",
        "Provide a concise Chinese summary and cite the exact observation IDs supporting it. Do not infer causes beyond the data.",
        JSON.stringify({ question, observations }),
      ].join("\n");
      const proc = Bun.spawn(
        [
          "codex",
          "exec",
          "--ignore-user-config",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "-C",
          workspace,
          "--json",
          "--output-schema",
          schemaPath,
          "--output-last-message",
          resultPath,
          "-",
        ],
        {
          cwd: workspace,
          env: {
            HOME: process.env.HOME,
            PATH: process.env.PATH,
            TMPDIR: tmpdir(),
            ...Object.fromEntries(
              [
                "http_proxy",
                "https_proxy",
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "NO_PROXY",
                "no_proxy",
              ].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
            ),
          },
          stdin: new Blob([prompt]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stop = () => proc.kill();
      signal.addEventListener("abort", stop, { once: true });
      try {
        if (signal.aborted) stop();
        const [exit, events, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        signal.throwIfAborted();
        if (exit !== 0) {
          const diagnostic = /401|unauthorized|invalid.api.key|not logged in/i.test(stderr + events)
            ? "authentication failed"
            : /dns|connection|network|proxy|stream disconnected|timed out/i.test(stderr + events)
              ? "connection failed"
              : "client execution failed";
          throw new Error(`Codex: ${diagnostic} (exit ${exit})`);
        }
        for (const line of events.split("\n").filter(Boolean)) {
          const event = JSON.parse(line);
          if (event.item && !["agent_message", "reasoning"].includes(event.item.type))
            throw new Error("Unexpected Codex tool activity");
        }
        return investigationAnswer.parse(await Bun.file(resultPath).json());
      } finally {
        signal.removeEventListener("abort", stop);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};

export function createInvestigationProviders() {
  return { agent: codexInvestigationAgent };
}

function windowRecords(slow: boolean): Observation[] {
  // Construct two balanced groups of completed cases. The prompt contains no answer labels.
  return Array.from({ length: 12 }, (_, index) => {
    const station = index % 2 === 0 ? "B7" : "M2";
    const duration = (slow && station === "M2" ? 90 : 0) + (10 + (Math.floor(index / 2) % 4));
    return {
      id: `obs-${index + 1}`,
      occurredAt: `2026-01-${String(index + 1).padStart(2, "0")}T09:00:00.000Z`,
      summary: `分拣站 ${station}，该工单从派发到完成 ${duration} 分钟，作业类型 S，件数 10，返工次数 0。`,
    };
  });
}

if (import.meta.main) {
  for (const slow of [true, false]) {
    const observations = windowRecords(slow);
    const run = createInvestigationRunner(
      new Map([
        [
          "synthetic-work-orders",
          {
            async read() {
              return observations;
            },
          },
        ],
      ]),
      codexInvestigationAgent,
    );
    const result = await run(
      "sandbox",
      {
        question: "请核查这一批工作记录是否有值得业务负责人追查的反复现象。",
        source: "synthetic-work-orders",
        query: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-15T00:00:00.000Z", limit: 12 },
      },
      AbortSignal.timeout(90000),
    );
    console.log(
      JSON.stringify({
        window: slow ? "comparison" : "control",
        status: result.status,
        summary: result.summary,
        evidence: result.evidence.map((o) => o.id),
      }),
    );
    assert.equal(result.status, slow ? "finding" : "no_finding");
    if (slow) {
      assert.ok(result.summary.includes("M2"));
      assert.ok(result.evidence.filter((e) => e.summary.includes("M2")).length >= 2);
    }
  }
}
