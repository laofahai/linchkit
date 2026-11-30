import type { ConfigurationReceipt, IntegerConfiguration } from "../background/configuration";
import type { createProposalFollowup } from "../background/followup";
import type { Job, JobStore } from "../background/jobs";
import type { FindingProposal } from "../background/proposals";
import type { Session } from "./api";

export type InvestigationJob = Omit<Job, "createdAt" | "availableAt" | "updatedAt"> & {
  createdAt: string;
};
export type RecentJob = Omit<Awaited<ReturnType<JobStore["recent"]>>[number], "createdAt"> & {
  createdAt: string;
};
export type Proposal = Pick<FindingProposal, "id" | "status" | "change" | "evidence">;
export type Configuration = IntegerConfiguration & { value: number; revision: string };
export type Execution = {
  receipt: ConfigurationReceipt | null;
  current: Pick<Configuration, "value" | "revision"> | null;
};
export type Followup = Awaited<ReturnType<ReturnType<typeof createProposalFollowup>["get"]>>;
export type Review = Followup["reviews"][number];
export type ReviewSession = Session & {
  supportsProposalFollowup: boolean;
  canApplyConfiguration: boolean;
  reviewTargets: Proposal["change"]["target"][];
};

export const targets = {
  organization: "本组织应用",
  host: "外部业务系统",
  linchkit: "LinchKit 框架",
};
export const kinds = { configuration: "配置", code: "代码", data: "数据" };
export const assessments = {
  improved: "有改善",
  unchanged: "没有明显变化",
  worse: "情况变差",
  inconclusive: "现有证据难以判断",
};
export const statusNames = {
  queued: "待调查",
  running: "调查中",
  succeeded: "已完成",
  failed: "调查失败",
  cancelled: "已取消",
  finding: "需要核对的发现",
  no_finding: "本轮无发现",
  insufficient_evidence: "证据不足",
  pending: "待审批",
  approved: "已批准",
  rejected: "已驳回",
};

export const jobPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const jobHref = (id: string) => `/investigations?${new URLSearchParams({ job: id })}`;
export const proposalsPath = (id: string) => `/api/jobs/${encodeURIComponent(id)}/proposals`;
export const proposalPath = (id: string, endpoint: string) =>
  `/api/proposals/${encodeURIComponent(id)}/${endpoint}`;

const messages: Record<number, string> = {
  400: "请核对所填内容和选择的证据。",
  401: "登录已过期，请重新登录。",
  403: "当前账号无权执行。",
  404: "记录不存在，或当前账号无权查看。",
  409: "状态或版本已改变，请重新读取并核对当前值。",
};

function check(response: Response) {
  if (!response.ok) {
    throw new Error(messages[response.status] ?? "暂时无法完成请求，请稍后重试。");
  }
  return response;
}
export async function getReviewData<T>(path: string, signal: AbortSignal): Promise<T> {
  return check(await fetch(path, { signal, cache: "no-store" })).json();
}
export async function postReviewData(path: string, body: object) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status === 409) {
    const failure: unknown = await response.json().catch(() => null);
    if (
      failure &&
      typeof failure === "object" &&
      "error" in failure &&
      failure.error === "sample_outside_configuration_window"
    ) {
      throw new Error("请使用这版配置生效之后、被替换之前完成取样的调查。");
    }
  }
  check(response);
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
export function when(value: string) {
  return Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : "时间未提供";
}
const evidenceTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });
export function compactTimes(text: string) {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (at) =>
    Number.isFinite(Date.parse(at)) ? evidenceTime.format(new Date(at)) : at,
  );
}
