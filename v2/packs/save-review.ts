import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Actor, Finding, Operation, Report } from "../core";

// An immutable aggregate from a human-initiated investigation, with no customer records.
const observation = {
  id: "OBS-001",
  source: "OpenObserve · odoo_operations · development · 2026-11-05 至 11-18（北京时间）",
  returnedEvents: 561,
  failedEvents: 64,
  validationRequests: 48,
  validationWithMessage: 0,
};
const proposal = "SAVE-001-v1";
type Decision = "approved" | "rejected";
interface DecisionInput {
  scope: string;
  proposal: string;
  actor: string;
  revision: string;
  decision: Decision;
}

interface ReviewDecisions {
  read(scope: string, proposal: string): Promise<{ decision: Decision } | null>;
  decide(input: DecisionInput): Promise<{ decision: Decision }>;
}

const revision = "1";
const proposalDescription =
  "在本地复核报告中显示错误详情覆盖率。缺乏错误详情时，报告标记为「归因待核查」，便于负责人判断是否需要补证。";
const scope = "local";

export function saveReviewOperations(directory: string): Operation[] {
  const path = join(directory, proposal + ".json");

  function readDecision(): Decision | null {
    try {
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (record.proposal !== proposal || !["approved", "rejected"].includes(record.decision)) {
        throw new Error("Invalid review record");
      }
      return record.decision;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  function writeDecision(decision: Decision) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = mkdtempSync(join(directory, ".decision-"));
    try {
      const staged = join(temp, "record.json");
      writeFileSync(
        staged,
        JSON.stringify({ proposal, decision, date: new Date().toISOString() }),
        { mode: 0o600 },
      );
      // Publish one complete immutable decision even when CLI, Web and MCP race.
      try {
        linkSync(staged, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    return readDecision();
  }

  return reviewOperations(
    {
      async read() {
        const decision = readDecision();
        return decision && { decision };
      },
      async decide(input) {
        const decision = writeDecision(input.decision);
        if (decision === null) throw new Error("Decision was not stored");
        return { decision };
      },
    },
    scope,
  );
}

export function reviewOperations(store: ReviewDecisions, allowedScope?: string): Operation[] {
  async function report(actor: Actor): Promise<Report> {
    const decision = (await store.read(actor.scope, proposal))?.decision ?? null;
    const evidence = observation.source;
    const verification = "等待变更后的独立业务样本，返工变化待核查。";
    const appliedEvidence =
      decision === "approved"
        ? `错误消息覆盖 ${observation.validationWithMessage}/${observation.validationRequests}；归因待核查。`
        : undefined;
    const findings: Finding[] = [
      {
        label: `保存事件：返回 ${observation.returnedEvents}，失败 ${observation.failedEvents}`,
        state: "observed",
        evidence,
      },
      {
        label: `其中 ${observation.validationRequests} 个请求出现校验异常`,
        state: "observed",
        evidence,
      },
      { label: "提案 " + proposal, state: "observed", evidence: proposalDescription },
      { label: "业务效果", state: "unknown", evidence: verification },
    ];
    if (appliedEvidence)
      findings.splice(2, 0, {
        label: "归因待核查",
        state: "unknown",
        evidence: appliedEvidence,
      });
    const phase =
      decision === "approved"
        ? "复核规则 v2 已生效"
        : decision === "rejected"
          ? "提案已驳回，保留 v1"
          : "复核规则 v1 · 提案待审";
    return {
      record: observation.id,
      summary: phase,
      findings,
      review: {
        proposal,
        change: proposalDescription,
        status: decision ?? "pending",
        source: observation.source,
        appliedEvidence,
        verification,
        metrics: [
          { label: "保存返回事件", value: String(observation.returnedEvents) },
          { label: "保存失败事件", value: String(observation.failedEvents) },
          { label: "出现校验异常的请求", value: String(observation.validationRequests) },
          {
            label: "含错误消息的校验异常请求",
            value: `${observation.validationWithMessage} / ${observation.validationRequests}`,
          },
        ],
      },
    };
  }

  const review: Operation = {
    name: "review_save_observation",
    title: "查看运单保存调查",
    description: "查看 OBS-001 的观测依据、待审建议及效果复查状态。",
    input: { name: "observation", label: "调查编号（OBS-001）" },
    async inspect(actor, id) {
      return (!allowedScope || actor.scope === allowedScope) && id === observation.id
        ? report(actor)
        : null;
    },
  };
  function decisionOperation(name: string, title: string, value: Decision): Operation {
    return {
      name,
      title,
      requiresHuman: true,
      description: proposalDescription + " 仅对本机演示生效。相同决定可重放；已裁决提案不能改判。",
      input: { name: "proposal", label: "确认提案编号（SAVE-001-v1）" },
      async inspect(actor: Actor, id: string) {
        if ((allowedScope && actor.scope !== allowedScope) || id !== proposal) return null;
        const applied = await store.decide({
          scope: actor.scope,
          proposal,
          actor: actor.id ?? "local-preview",
          revision,
          decision: value,
        });
        if (value !== applied.decision) return { conflict: true } as const;
        return report(actor);
      },
    };
  }
  return [
    review,
    decisionOperation("approve_save_review", "批准本地复核规则", "approved"),
    decisionOperation("reject_save_review", "驳回本地复核规则", "rejected"),
  ];
}
