import type { ActionValue, Report, Runtime } from "../core";
import { type ActionModelVersion, modelPrecondition } from "../model-precondition";

export type CatalogOperation = Runtime["catalog"][number];
export type BrowserActionModel = ActionModelVersion & { actorScope?: string };
export type Model = BrowserActionModel & {
  name: string;
  operations: CatalogOperation[];
};

export type Session = {
  organization: string;
  principalId: string;
  role: string;
  canInvestigate: boolean;
};

export async function readJSON<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, cache: "no-store" });
  if (!response.ok)
    throw new Error(response.status === 401 ? "登录已失效，请重新登录。" : "暂时无法读取数据。");
  return response.json();
}

const errors: Record<string, string> = {
  invalid_input: "请核对填写内容。",
  identity_changed: "登录账号已切换。请用当前账号重新打开表单。",
  model_changed: "应用模型已更新。输入已保留，请更新后再确认提交。",
  record_stale: "记录已被更新。请重新打开记录核对最新内容。",
  record_conflict: "记录已发生变化。请重新打开记录。",
  invalid_transition: "记录的当前状态已不允许执行此动作。",
  host_access_denied: "当前账号无法执行此动作。",
  host_rejected: "外部系统拒绝了此次变更。",
  host_outcome_unverified: "请先核对外部系统的记录，再决定是否重试。",
  host_unavailable: "外部系统暂时不可用。",
};

export async function invokeAction(
  operation: CatalogOperation,
  input: Record<string, ActionValue>,
  model: BrowserActionModel,
): Promise<Report> {
  const unavailable = () =>
    Object.assign(new Error("没有收到完整结果。请先核对执行回执或记录状态。"), {
      code: "action_response_unavailable",
    });
  const { result, status } = await fetch(`/api/actions/${encodeURIComponent(operation.name)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...modelPrecondition(model, model.actorScope),
    },
    body: JSON.stringify(input),
  })
    .then(async (response) => ({ result: await response.json(), status: response.status }))
    .catch(() => {
      throw unavailable();
    });
  if (
    typeof result?.ok !== "boolean" ||
    (status >= 500 && !["host_unavailable", "host_outcome_unverified"].includes(result.error))
  )
    throw unavailable();
  if (!result.ok) {
    throw Object.assign(new Error(errors[result.error] ?? "动作未完成。"), { code: result.error });
  }
  return result.report;
}

export const entityOf = (operation: CatalogOperation) => operation._meta?.["linchkit/entity"];
