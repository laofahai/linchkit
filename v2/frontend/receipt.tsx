import {
  Alert,
  AlertDescription,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@linchkit/ui-kit/components";
import {
  Check,
  ChevronDown,
  CircleCheck,
  CircleX,
  ClipboardList,
  Clock3,
  ListChecks,
} from "lucide-react";
import type { Finding, JsonValue, Report } from "../core";
import { type CatalogOperation, entityOf } from "./api";
import { StatusBadge, Surface, SurfaceTitle } from "./presentation";

export function primaryKey(reader: CatalogOperation) {
  const entity = entityOf(reader);
  const refs = new Set(entity?.relations?.flatMap((r) => [r.field, `${r.field}_label`]));
  return (
    Object.entries(reader.outputSchema?.properties ?? {}).find(
      ([key, field]) =>
        key !== "id" &&
        key !== "revision" &&
        key !== entity?.stateField &&
        !refs.has(key) &&
        field.type === "string",
    )?.[0] ?? "id"
  );
}

const findingLabels = {
  present: "已提供",
  missing: "待补齐",
  not_required: "无需提供",
  unknown: "待核实",
  observed: "已观察",
};
const reviewLabels = { pending: "待裁决", approved: "已批准", rejected: "已驳回" };

function ResultValue({ value }: { value: JsonValue }) {
  if (value === null) return <>—</>;
  if (typeof value === "boolean") return <>{value ? "是" : "否"}</>;
  if (typeof value !== "object") return <>{String(value)}</>;
  return (
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-xs">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function Findings({ findings }: { findings: Finding[] }) {
  return (
    <ul className="divide-y divide-border">
      {findings.map((finding) => (
        <li
          key={`${finding.label}/${finding.state}/${finding.evidence}`}
          className="grid gap-x-4 gap-y-1 py-2.5 text-sm sm:grid-cols-4"
        >
          <span className="flex flex-wrap items-baseline gap-2 font-medium">
            {finding.label}
            <span className="text-xs font-normal text-muted-foreground">
              {findingLabels[finding.state]}
            </span>
          </span>
          <span className="min-w-0 wrap-anywhere text-muted-foreground sm:col-span-3">
            {finding.evidence}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ActionReceipt({
  report,
  operation,
}: {
  report: Report;
  operation: CatalogOperation;
}) {
  const fields = operation.outputSchema?.properties;
  const output =
    report.output && typeof report.output === "object" && !Array.isArray(report.output)
      ? report.output
      : undefined;
  const values = Object.entries(output ?? {});
  const entity = entityOf(operation);
  const state = entity?.stateField && output?.[entity.stateField];
  const stateLabel =
    typeof state === "string"
      ? (fields?.[entity?.stateField ?? ""]?.["x-value-labels"]?.[state] ?? state)
      : undefined;
  const subject = output?.[primaryKey(operation)] ?? output?.id;
  const recordTitle =
    typeof subject === "string" || typeof subject === "number" ? String(subject) : undefined;
  const native = entity?.source === "native";
  const title =
    native &&
    (!report.summary || report.summary === entity.title) &&
    entity.role === "transition" &&
    stateLabel &&
    recordTitle
      ? `${recordTitle} · ${stateLabel}`
      : native &&
          report.summary === entity.title &&
          recordTitle &&
          (entity.role === "edit" || entity.role === "create")
        ? `${recordTitle} · ${entity.role === "edit" ? "修改已保存" : "已创建"}`
        : report.summary || `${operation.title}已完成`;
  const review = report.review;
  const unresolved = report.findings.filter(
    (item) => item.state === "missing" || item.state === "unknown",
  );
  const pending = !!unresolved.length || review?.status === "pending";
  const rejected = review?.status === "rejected";
  const Icon = rejected ? CircleX : pending ? Clock3 : CircleCheck;
  return (
    <Surface aria-label="执行回执">
      <div role="status" className="flex items-start gap-3 px-4 py-4 sm:px-5">
        <StatusBadge
          tone={rejected ? "danger" : pending ? "warning" : "success"}
          className="size-9 shrink-0 justify-center"
        >
          <Icon aria-hidden="true" className="size-4" />
        </StatusBadge>
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{operation.title} · 执行结果</p>
          <SurfaceTitle className="mt-1 block break-words">{title}</SurfaceTitle>
        </div>
      </div>
      {!!unresolved.length && (
        <div className="px-4 pb-3 sm:px-5">
          <Alert>
            <Clock3 aria-hidden />
            <AlertDescription>
              <Findings findings={unresolved} />
            </AlertDescription>
          </Alert>
        </div>
      )}
      {review && (
        <section className="space-y-2 border-t px-4 py-4 text-sm sm:px-5">
          <h3 className="flex flex-wrap items-center gap-2 font-semibold">
            <ClipboardList aria-hidden="true" className="size-4 text-muted-foreground" />
            变更提案
            <StatusBadge
              tone={
                review.status === "pending"
                  ? "warning"
                  : review.status === "approved"
                    ? "success"
                    : "danger"
              }
            >
              {reviewLabels[review.status]}
            </StatusBadge>
          </h3>
          <p className="break-words">{review.change}</p>
          {review.verification && (
            <p className="break-words text-muted-foreground">{review.verification}</p>
          )}
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                查看提案依据
                <ChevronDown aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <p className="mt-2 break-words">{review.source}</p>
              {review.appliedEvidence && (
                <p className="mt-1 flex items-baseline gap-2">
                  <Check aria-hidden="true" className="size-3 shrink-0" />
                  {review.appliedEvidence}
                </p>
              )}
              <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                {review.metrics.map((m) => (
                  <div key={m.label}>
                    <dt className="text-xs text-muted-foreground">{m.label}</dt>
                    <dd>{m.value}</dd>
                  </div>
                ))}
              </dl>
            </CollapsibleContent>
          </Collapsible>
        </section>
      )}
      {(report.findings.length > unresolved.length || values.length > 0) && (
        <Collapsible className="border-t">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="w-full justify-start px-4 sm:px-5">
              <ListChecks aria-hidden="true" />
              查看执行明细
              <ChevronDown aria-hidden="true" className="ml-auto" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 px-4 pb-4 sm:px-5">
            <Findings
              findings={report.findings.filter(
                (item) => item.state !== "missing" && item.state !== "unknown",
              )}
            />
            {!!values.length && (
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                {values.map(([name, value]) => (
                  <div key={name} className="min-w-0">
                    <dt className="text-xs text-muted-foreground">
                      {fields?.[name]?.title ?? name}
                    </dt>
                    <dd className="mt-1 break-words">
                      {fields?.[name]?.["x-value-labels"]?.[String(value)] ?? (
                        <ResultValue value={value} />
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </CollapsibleContent>
        </Collapsible>
      )}
    </Surface>
  );
}
