import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  NativeSelect,
  NativeSelectOption,
} from "@linchkit/ui-kit/components";
import { useQuery } from "@tanstack/react-query";
import {
  AlarmClock,
  ArrowRight,
  ChevronDown,
  ClipboardCheck,
  Database,
  Search,
} from "lucide-react";
import { type FormEvent, useDeferredValue, useState } from "react";
import { type CatalogOperation, entityOf, readJSON } from "./api";
import { StatusBadge, type StatusTone, Surface, SurfaceTitle } from "./presentation";

export function Reminders({
  scope,
  recordHref,
}: {
  scope: string;
  recordHref: (reader: string, id: string) => string;
}) {
  const reminders = useQuery({
    queryKey: ["reminders", scope],
    queryFn: ({ signal }) =>
      readJSON<{
        reminders: {
          title: string;
          reader: string;
          recordId: string;
          stateLabel: string;
          hours: number;
        }[];
      }>("/api/reminders", signal),
  });
  if (reminders.isError)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        待办提醒暂时无法读取。
      </p>
    );
  if (!reminders.data?.reminders.length) return null;
  return (
    <Alert role="status">
      <AlarmClock aria-hidden />
      <AlertTitle>到期待办</AlertTitle>
      <AlertDescription>
        <ul className="space-y-1">
          {reminders.data.reminders.map((item) => (
            <li key={`${item.reader}/${item.recordId}`}>
              <Button variant="link" size="sm" className="px-0" asChild>
                <a href={recordHref(item.reader, item.recordId)}>{item.title}</a>
              </Button>{" "}
              · {item.stateLabel}已满 {item.hours} 小时
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

type ReviewJob = {
  id: string;
  status: string;
  question?: string;
  request?: { query: { from: string; to: string } };
  result?: {
    summary?: string;
    status: string;
    reviewedObservations: number;
    evidence: { id: string; summary: string }[];
  };
};
const jobStatus: Record<string, string> = {
  queued: "等待调查",
  running: "正在调查",
  failed: "调查失败",
  cancelled: "已取消",
  succeeded: "调查已完成",
};
const reviewStatus: Record<string, string> = {
  finding: "需要核对",
  no_finding: "本轮无发现",
  insufficient_evidence: "证据不足",
};
const reviewTone: Record<string, StatusTone> = {
  queued: "neutral",
  running: "info",
  failed: "danger",
  cancelled: "neutral",
  succeeded: "success",
  finding: "warning",
  no_finding: "success",
  insufficient_evidence: "warning",
};
const reviewDate = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
function formatTime(value: string) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? reviewDate.format(at) : value;
}
const investigationHref = (id: string) => `/investigations?${new URLSearchParams({ job: id })}`;

export function WorkReview({ scope }: { scope: string }) {
  const jobs = useQuery({
    queryKey: ["recent-jobs", scope],
    queryFn: ({ signal }) => readJSON<ReviewJob[]>("/api/jobs", signal),
  });
  const latest = jobs.data?.[0];
  const recent = jobs.data?.find((job) => job.status === "succeeded") ?? latest;
  const details = useQuery({
    queryKey: ["job", scope, recent?.id],
    queryFn: ({ signal }) =>
      readJSON<ReviewJob>(`/api/jobs/${encodeURIComponent(recent?.id ?? "")}`, signal),
    enabled: recent?.status === "succeeded",
  });
  const result = details.data?.result;
  const title = result?.summary?.match(/^[^。！？\n]+[。！？]?/)?.[0] ?? recent?.question ?? "";
  return (
    <Surface aria-labelledby="work-review-heading">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5">
        <SurfaceTitle id="work-review-heading">
          <ClipboardCheck className="size-4 text-primary" aria-hidden />
          最近业务复查
        </SurfaceTitle>
        {recent && (
          <StatusBadge tone={reviewTone[result?.status ?? recent.status]}>
            {reviewStatus[result?.status ?? ""] ?? jobStatus[recent.status]}
          </StatusBadge>
        )}
      </header>
      {jobs.isError || details.isError ? (
        <div role="alert" className="flex items-center gap-3 p-4 text-sm">
          暂时无法读取复查。
          <Button
            variant="outline"
            size="sm"
            onClick={() => void (jobs.isError ? jobs.refetch() : details.refetch())}
          >
            重试
          </Button>
        </div>
      ) : jobs.isPending || (recent?.status === "succeeded" && details.isPending) ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          正在读取复查…
        </p>
      ) : !recent ? (
        <p className="p-4 text-sm text-muted-foreground">还没有调查记录。</p>
      ) : (
        <div className="space-y-3.5 px-4 py-4 sm:px-5">
          {title && <p className="text-base font-medium leading-relaxed text-pretty">{title}</p>}
          {result && (
            <p className="text-xs text-muted-foreground">
              已核查 {result.reviewedObservations} 条记录
              {details.data?.request?.query.to &&
                ` · 取样截至 ${formatTime(details.data.request.query.to)}`}
            </p>
          )}
          {result && result.evidence.length > 0 && (
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button variant="outline" size="sm">
                  <ChevronDown aria-hidden />
                  核对引用证据（{result.evidence.length} 条）
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ol className="mt-2 max-h-52 list-decimal space-y-2 overflow-auto pl-5 text-xs leading-5 text-muted-foreground">
                  {result.evidence.map((e) => (
                    <li key={e.id} className="wrap-anywhere">
                      {e.summary.replace(
                        /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,
                        formatTime,
                      )}
                    </li>
                  ))}
                </ol>
              </CollapsibleContent>
            </Collapsible>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button asChild variant="link" className="px-0">
              <a href={investigationHref(recent.id)}>
                查看复查与处理进度 <ArrowRight aria-hidden />
              </a>
            </Button>
            {latest && latest.id !== recent.id && (
              <Button asChild variant="ghost" size="sm">
                <a href={investigationHref(latest.id)}>最新调查 · {jobStatus[latest.status]}</a>
              </Button>
            )}
          </div>
        </div>
      )}
    </Surface>
  );
}

export function HostLookup({
  reader,
  operations,
  scope,
  generation,
  recordHref,
}: {
  reader: CatalogOperation;
  operations: readonly CatalogOperation[];
  scope: string;
  generation?: string;
  recordHref: (id: number) => string;
}) {
  const entity = entityOf(reader);
  const match = operations.flatMap((operation) => {
    const view = entityOf(operation);
    if (view?.source !== "native" || !["create", "edit"].includes(view.role)) return [];
    return (view.relations ?? [])
      .filter((item) => item.to === entity?.name)
      .map((relation) => ({ operation, relation }));
  })[0];
  const [term, setTerm] = useState("");
  const [manual, setManual] = useState(false);
  const search = useDeferredValue(term.trim());
  const candidates = useQuery({
    queryKey: [
      "host-lookup",
      scope,
      generation,
      match?.operation.name,
      match?.relation.field,
      search,
    ],
    enabled: !!match && !manual,
    queryFn: async ({ signal }) => {
      if (!match) return null;
      const { operation, relation } = match;
      const path = `/api/relations/${encodeURIComponent(operation.name)}/${encodeURIComponent(relation.field)}?${new URLSearchParams({ q: search })}`;
      const response = await fetch(path, { signal, cache: "no-store" });
      if (response.status === 501) return null;
      if (!response.ok) throw new Error("暂时无法读取可选记录。");
      return (await response.json()) as { options: { id: number; label: string }[] };
    },
  });
  const supported = !!match && candidates.data !== null;
  const lookup = supported && !manual;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = Number(new FormData(event.currentTarget).get("id"));
    if (Number.isSafeInteger(id) && id > 0) location.assign(recordHref(id));
  }
  return (
    <Surface className="max-w-xl">
      <header className="flex items-center gap-3 border-b px-5 py-4 sm:px-6">
        <Database className="size-5 text-primary" aria-hidden />
        <SurfaceTitle>查找原系统记录</SurfaceTitle>
      </header>
      <form onSubmit={submit} className="space-y-5 p-5 sm:p-6">
        {lookup ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="host-search">{entity?.title}名称</Label>
              <Input
                id="host-search"
                type="search"
                value={term}
                onChange={(event) => setTerm(event.target.value)}
                placeholder="输入名称筛选"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="host-id">{match?.relation.title}</Label>
              <NativeSelect
                className="w-full"
                key={search}
                id="host-id"
                name="id"
                required
                disabled={candidates.isPending || candidates.isError || search !== term.trim()}
              >
                <NativeSelectOption value="">
                  {candidates.isPending
                    ? "正在查找…"
                    : candidates.data?.options.length
                      ? "请选择"
                      : "没有匹配的记录"}
                </NativeSelectOption>
                {candidates.data?.options.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {candidates.isError && <p role="alert">{candidates.error.message} 请重新搜索。</p>}
            </div>
          </>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="host-id">原系统记录编号</Label>
            <Input id="host-id" name="id" type="number" min={1} step={1} required />
            <p className="text-xs text-muted-foreground">使用记录在原系统中的编号。</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={lookup && (candidates.isPending || candidates.isError)}>
            <ArrowRight aria-hidden /> 打开记录
          </Button>
          {supported && (
            <Button variant="ghost" type="button" onClick={() => setManual(!manual)}>
              <Search aria-hidden /> {manual ? "按名称查找" : "按编号打开"}
            </Button>
          )}
        </div>
      </form>
    </Surface>
  );
}
