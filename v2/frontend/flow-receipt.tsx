import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@linchkit/ui-kit/components";
import { ArrowRight, ChevronDown, CircleCheck, Clock3, GitBranch, ShieldAlert } from "lucide-react";
import type { ActionValue, JsonValue, Report } from "../core";
import { hostDispatchInterrupted } from "../flows/types";
import type { CatalogOperation } from "./api";
import { StatusBadge, type StatusTone, Surface, SurfaceTitle } from "./presentation";

const receiptLabels: Record<string, string> = {
  dispatching: "执行已登记",
  unknown: "结果待核实",
  not_dispatched: "尚未下发",
  applied: "已执行",
  reconciled: "回读满足完成条件",
  rejected: "已拒绝",
};

const tones: Record<string, StatusTone> = {
  dispatching: "info",
  unknown: "warning",
  not_dispatched: "neutral",
  applied: "success",
  reconciled: "success",
  rejected: "danger",
  ready: "info",
  compensating: "warning",
  awaiting_verification: "warning",
  needs_attention: "warning",
  model_changed: "warning",
  completed: "success",
  compensated: "success",
};

const receiptReasons: Record<string, string> = {
  output_evidence_missing: "已核对目标状态，但缺少原动作返回的记录编号或版本。",
  output_binding_unavailable: "本步缺少可用的上一动作结果，未执行。",
  host_access_denied: "当前主体没有原系统的执行权限。",
  host_rejected: "原系统拒绝了这次操作。",
  host_unavailable: "连接不可用，本次未下发。",
  [hostDispatchInterrupted]: "原请求尚未下发，编号已封存。",
  invalid_transition: "记录已不在执行所需的状态。",
  record_stale: "业务记录已更新。",
  verification_pending: "动作已返回，完成条件仍待核实。",
};

const guidance: Record<string, string> = {
  ready: "本次确认只执行下面这一步。",
  compensating: "之前已确认的操作可以补偿，请核对下一步后再执行。",
  awaiting_verification: "请先核对原请求。核实只会查询结果或更新执行凭据。",
  needs_attention: "请核对已完成的步骤和外部系统状态，再决定如何处理。",
  model_changed: "本次流程绑定的定义版本已变更，需由维护者核对原定义。",
};

const advanceLabels: Record<string, string> = {
  ready: "确认下一步",
  compensating: "确认执行补偿",
  awaiting_verification: "核实这一步",
};

const isObject = (value: JsonValue | undefined): value is { [name: string]: JsonValue } =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function FlowReceipt({
  report,
  operation,
  operations,
  onAction,
}: {
  report: Report;
  operation: CatalogOperation;
  operations: readonly CatalogOperation[];
  onAction: (operation: CatalogOperation, defaults: Record<string, ActionValue>) => void;
}) {
  const result = isObject(report.output) ? report.output : {};
  const receipts = Array.isArray(result.receipts) ? result.receipts.filter(isObject) : [];
  const getTitle = (name: JsonValue | undefined) =>
    operations.find((item) => item.name === name)?.title ?? (typeof name === "string" ? name : "");
  const flow = operation._meta?.["linchkit/flow"]?.name;
  const advance = operations.find(
    (item) =>
      item._meta?.["linchkit/flow"]?.name === flow &&
      item._meta?.["linchkit/flow"]?.role === "advance",
  );
  const start = operations.find(
    (item) =>
      item._meta?.["linchkit/flow"]?.name === flow &&
      item._meta?.["linchkit/flow"]?.role === "start",
  );
  const takeover = operations.find(
    (item) =>
      item._meta?.["linchkit/flow"]?.name === flow &&
      item._meta?.["linchkit/flow"]?.role === "takeover",
  );
  const owned = result.ownedByCaller !== false;
  const mayTakeover = !owned && result.canTakeover === true;
  const status = String(result.status ?? "");
  const canAdvance = status !== "awaiting_verification" || result.canVerify === true;
  const revision = result.revision;
  const next = getTitle(result.nextAction);
  const recoveredStep = receipts.some(
    (receipt) =>
      receipt.index === result.index &&
      receipt.direction === result.direction &&
      receipt.error === hostDispatchInterrupted,
  );
  const instruction = recoveredStep ? "确认后，系统会用新编号执行这一步。" : guidance[status];
  const Icon =
    status === "completed" || status === "compensated"
      ? CircleCheck
      : status === "needs_attention" || status === "model_changed"
        ? ShieldAlert
        : Clock3;
  return (
    <Surface aria-label="流程进度">
      <div role="status" className="flex items-start gap-3 border-b px-4 py-5 sm:px-6">
        <StatusBadge tone={tones[status]} className="size-9 shrink-0 justify-center">
          <Icon className="size-4 shrink-0" aria-hidden />
        </StatusBadge>
        <div className="min-w-0">
          <SurfaceTitle>{report.summary}</SurfaceTitle>
          {!owned ? (
            <p className="mt-0.5 text-sm text-muted-foreground">
              {mayTakeover
                ? status === "awaiting_verification"
                  ? "接管时会核对原请求的下发状态，再更新执行身份。"
                  : "流程由你授权的 Agent 执行。接管后，你可以继续处理。"
                : status === "awaiting_verification"
                  ? "Agent 的原请求正在等待结果。核实之前暂不能接管。"
                  : "这条流程的执行身份是你授权的 Agent。"}
            </p>
          ) : (
            <>
              {result.takenOver === true && <StatusBadge tone="info">已由本人接管</StatusBadge>}
              {instruction && (
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {canAdvance ? instruction : "需要到原系统核对执行结果。"}
                </p>
              )}
            </>
          )}
        </div>
      </div>
      {!!receipts.length && (
        <ol aria-label="已登记的步骤" className="divide-y px-4 sm:px-6">
          {receipts.map((receipt) => (
            <li
              key={`${receipt.direction}/${receipt.index}`}
              className="flex flex-wrap items-start justify-between gap-x-5 gap-y-2 py-3 text-sm"
            >
              <div className="min-w-0">
                <p className="flex items-center gap-2 font-medium">
                  <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  {receipt.direction === "compensating" && "补偿 · "}
                  {getTitle(receipt.action)}
                </p>
                {receiptReasons[String(receipt.error)] && (
                  <p className="mt-0.5 pl-6 text-xs text-muted-foreground">
                    {receiptReasons[String(receipt.error)]}
                  </p>
                )}
                {typeof receipt.hostRequestKey === "string" && (
                  <Collapsible className="pl-6">
                    <CollapsibleTrigger asChild>
                      <Button variant="ghost" size="xs">
                        <ChevronDown aria-hidden />
                        执行凭据
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <code className="block break-all text-xs text-muted-foreground select-all">
                        {receipt.hostRequestKey}
                      </code>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
              <StatusBadge tone={tones[String(receipt.status)]}>
                {receiptLabels[String(receipt.status)] ?? "未知状态"}
              </StatusBadge>
            </li>
          ))}
        </ol>
      )}
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-4 sm:px-6">
        <div className="min-w-0 space-y-1">
          {next && (
            <p className="break-words text-sm font-medium">
              {status === "awaiting_verification" ? "待核实" : "下一步"} · {next}
            </p>
          )}
          <p className="break-all text-xs text-muted-foreground">流程编号 {report.record}</p>
        </div>
        {takeover && mayTakeover && typeof revision === "number" ? (
          <Button onClick={() => onAction(takeover, { request_key: report.record, revision })}>
            接管流程
            <ArrowRight aria-hidden />
          </Button>
        ) : owned &&
          advance &&
          canAdvance &&
          typeof revision === "number" &&
          advanceLabels[status] ? (
          <Button onClick={() => onAction(advance, { request_key: report.record, revision })}>
            {advanceLabels[status]}
            <ArrowRight aria-hidden />
          </Button>
        ) : start && ["completed", "compensated", "rejected"].includes(status) ? (
          <Button variant="outline" onClick={() => onAction(start, {})}>
            新建流程
          </Button>
        ) : null}
      </footer>
    </Surface>
  );
}
