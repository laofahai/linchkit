import { CardContent, CardDescription, CardHeader, CardTitle } from "@linchkit/ui-kit/components";
import { ArrowRight, FileText, Unplug } from "lucide-react";
import { type Control, useWatch } from "react-hook-form";
import type { ActionValue } from "../core";
import type { CatalogOperation } from "./api";
import { StatusBadge, Surface } from "./presentation";
import { primaryKey } from "./receipt";

export function ActionTarget({
  operation,
  record,
}: {
  operation: CatalogOperation;
  record?: Record<string, ActionValue>;
}) {
  const entity = operation._meta?.["linchkit/entity"];
  const host = !!operation._meta?.["linchkit/host-write"];
  if (!record || (!entity && !host)) return null;
  const fields = operation.outputSchema?.properties ?? {};
  const titleField = primaryKey(operation);
  const title = titleField !== "id" ? record[titleField] : undefined;
  const stateValues = entity?.stateField
    ? fields[entity.stateField]?.["x-value-labels"]
    : undefined;
  const Icon = host ? Unplug : FileText;
  const transition = entity?.role === "transition" && entity.from && entity.to;
  const relationFields = new Set(
    entity?.relations?.flatMap((relation) => [relation.field, `${relation.field}_label`]),
  );
  const facts = transition
    ? Object.entries(fields)
        .filter(
          ([name]) =>
            name !== titleField &&
            name !== "id" &&
            name !== "revision" &&
            name !== entity?.stateField &&
            !relationFields.has(name) &&
            record[name] !== undefined,
        )
        .slice(0, 3)
    : [];
  return (
    <Surface aria-label="本次操作对象">
      <CardHeader className="border-b pt-3">
        <CardDescription className="flex items-center gap-2">
          <Icon aria-hidden="true" className="size-4" />
          {entity?.title ?? "目标记录"}
        </CardDescription>
        <CardTitle className="wrap-anywhere">{title ?? `#${record.id}`}</CardTitle>
      </CardHeader>
      {transition && entity.from && entity.to && (
        <CardContent>
          <dl className="flex flex-wrap items-center gap-3 py-3">
            <div>
              <dt className="text-xs text-muted-foreground">当前状态</dt>
              <dd className="mt-1">
                <StatusBadge>{stateValues?.[entity.from] ?? entity.from}</StatusBadge>
              </dd>
            </div>
            <div aria-hidden="true">
              <ArrowRight className="size-4 text-muted-foreground" />
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">确认后</dt>
              <dd className="mt-1">
                <StatusBadge tone="info">{stateValues?.[entity.to] ?? entity.to}</StatusBadge>
              </dd>
            </div>
          </dl>
        </CardContent>
      )}
      {!!facts.length && (
        <dl className="flex flex-wrap gap-x-4 gap-y-2 border-t px-3 py-2.5 text-xs">
          {facts.map(([name, field]) => {
            const value = record[name];
            return (
              <div key={name} className="flex min-w-0 items-baseline gap-1.5">
                <dt className="text-muted-foreground">{field.title}</dt>
                <dd className="break-words font-medium">
                  {field["x-value-labels"]?.[String(value)] ??
                    (typeof value === "boolean" ? (value ? "是" : "否") : String(value))}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {host && (
        <CardDescription className="px-4 py-3">
          将以当前账号的权限写入外部系统。结果存疑时，可用原请求编号查询回执。
        </CardDescription>
      )}
    </Surface>
  );
}

export function actionInputs(
  operation: CatalogOperation,
  draft: Partial<Record<string, string>>,
  original?: Record<string, ActionValue>,
) {
  const input: Record<string, ActionValue> = {};
  for (const [name, schema] of Object.entries(operation.inputSchema.properties)) {
    if (original && (name === "id" || name === "revision")) continue;
    const raw = draft[name];
    if (raw === "" || raw === undefined) continue;
    const value =
      schema.type === "boolean" ? raw === "true" : schema.type === "string" ? raw : Number(raw);
    if (operation._meta?.["linchkit/entity"]?.role !== "edit" || value !== original?.[name])
      input[name] = value;
  }
  return input;
}

export function EditPreview({
  operation,
  record,
  control,
}: {
  operation: CatalogOperation;
  record: Record<string, ActionValue>;
  control: Control<Record<string, string>>;
}) {
  const draft = useWatch({ control });
  const changes = Object.entries(actionInputs(operation, draft, record));
  if (!changes.length) return null;
  function display(name: string, value?: ActionValue) {
    if (value === undefined) return "未填写";
    const labels = operation.inputSchema.properties[name]?.["x-value-labels"];
    return (
      labels?.[String(value)] ??
      (typeof value === "boolean" ? (value ? "是" : "否") : String(value))
    );
  }
  return (
    <Surface aria-label="待保存的修改" className="gap-2 py-3">
      <CardHeader>
        <CardTitle>
          本次修改 <StatusBadge>{changes.length} 项</StatusBadge>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="space-y-2">
          {changes.map(([name, value]) => (
            <div key={name} className="grid gap-1 sm:grid-cols-3 sm:gap-2">
              <dt className="break-words text-muted-foreground">
                {operation.inputSchema.properties[name]?.title}
              </dt>
              <dd className="flex flex-wrap items-baseline gap-2 wrap-anywhere sm:col-span-2">
                <del className="text-muted-foreground">{display(name, record[name])}</del>
                <span aria-hidden="true">→</span>
                <span className="sr-only">变更为</span>
                <strong>{display(name, value)}</strong>
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Surface>
  );
}
