import {
  Button,
  NativeSelect,
  NativeSelectOption,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@linchkit/ui-kit/components";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ClipboardList,
  Database,
  FolderOpen,
  Inbox,
  Link2,
  LoaderCircle,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import type { ActionValue, InputField } from "../core";
import { type CatalogOperation, entityOf, readJSON } from "./api";
import { Reminders, WorkReview } from "./overview";
import { StatusBadge, Surface, SurfaceTitle } from "./presentation";
import { primaryKey } from "./records";

export type WorkQueue = { reader: CatalogOperation; state: string; label: string };
export type WorkspaceEntry = { title: string; href: string; kind: "native" | "host" | "action" };

type QueuePage = {
  records: (Record<string, ActionValue> & { id: string | number })[];
  nextCursor?: string | null;
};

const queueId = (queue: WorkQueue) => `${queue.reader.name}/${queue.state}`;
const entryKinds = {
  native: { icon: FolderOpen, label: "业务记录" },
  host: { icon: Link2, label: "外部系统" },
  action: { icon: Wrench, label: "业务动作" },
};

export function WorkspaceOverview({
  queues,
  entries,
  readers = [...new Map(queues.map(({ reader }) => [reader.name, reader])).values()],
  scope,
  generation,
  canInvestigate,
  queueHref,
  recordHref,
}: {
  queues: WorkQueue[];
  entries: WorkspaceEntry[];
  readers?: CatalogOperation[];
  scope: string;
  generation: string;
  canInvestigate: boolean;
  queueHref: (queue: WorkQueue) => string;
  recordHref: (reader: string, id: string | number, queue?: WorkQueue) => string;
}) {
  const showEntries = !queues.length && !readers.length;
  return (
    <div className="space-y-5">
      <Reminders scope={scope} recordHref={recordHref} />
      {queues.length > 0 && <TaskQueue {...{ queues, scope, generation, queueHref, recordHref }} />}
      {(readers.length > 0 || canInvestigate) && (
        <div
          className={
            readers.length > 0 && canInvestigate
              ? "grid items-start gap-4 lg:grid-cols-3"
              : undefined
          }
        >
          {readers.length > 0 && (
            <div className="min-w-0 lg:col-span-2">
              <RecentRecords {...{ readers, scope, generation, recordHref, entries }} />
            </div>
          )}
          {canInvestigate && <WorkReview scope={scope} />}
        </div>
      )}
      {showEntries && <BusinessEntries entries={entries} />}
    </div>
  );
}

function rowFields(reader: CatalogOperation) {
  const entity = entityOf(reader);
  const primary = primaryKey(reader);
  const refs = new Set(entity?.relations?.map((ref) => ref.field));
  return Object.entries(reader.outputSchema?.properties ?? {})
    .filter(
      ([key]) =>
        key !== primary &&
        key !== "revision" &&
        key !== "id" &&
        key !== entity?.stateField &&
        !refs.has(key),
    )
    .slice(0, 2);
}

function displayValue(field: InputField | undefined, value: ActionValue | undefined) {
  if (value === undefined) return "—";
  return (
    field?.["x-value-labels"]?.[String(value)] ??
    (typeof value === "boolean" ? (value ? "是" : "否") : String(value))
  );
}

function RecentRecords({
  readers,
  scope,
  generation,
  recordHref,
  entries,
}: {
  readers: CatalogOperation[];
  scope: string;
  generation: string;
  recordHref: (name: string, id: string | number) => string;
  entries: WorkspaceEntry[];
}) {
  const [choice, setChoice] = useState("");
  const reader = readers.find((op) => op.name === choice) ?? readers[0];
  const records = useQuery({
    queryKey: ["workspace-records", scope, generation, reader?.name],
    enabled: !!reader,
    queryFn: ({ signal }) =>
      readJSON<QueuePage>(`/api/collections/${encodeURIComponent(reader?.name ?? "")}`, signal),
  });
  if (!reader) return null;
  const entity = entityOf(reader),
    primary = primaryKey(reader),
    fields = rowFields(reader);
  const listEntry = entries.find(
    (e) =>
      e.kind === "native" &&
      new URL(e.href, location.origin).searchParams.get("list") === reader.name,
  );
  const stateField = entity?.stateField;
  return (
    <Surface aria-labelledby="recent-records">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-3">
          <SurfaceTitle id="recent-records">最近创建的记录</SurfaceTitle>
          {readers.length > 1 ? (
            <NativeSelect
              aria-label="选择业务记录"
              size="sm"
              value={reader.name}
              onChange={(e) => setChoice(e.target.value)}
            >
              {readers.map((op) => (
                <NativeSelectOption key={op.name} value={op.name}>
                  {entityOf(op)?.title ?? op.title}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : (
            <span className="text-xs text-muted-foreground">{entity?.title ?? reader.title}</span>
          )}
        </div>
        {listEntry && (
          <Button variant="ghost" size="sm" asChild>
            <a href={listEntry.href}>
              全部记录 <ArrowRight aria-hidden />
            </a>
          </Button>
        )}
      </header>
      {records.isError ? (
        <div role="alert" className="flex items-center gap-3 p-4 text-sm">
          暂时无法读取记录。
          <Button variant="outline" size="sm" onClick={() => void records.refetch()}>
            重试
          </Button>
        </div>
      ) : records.isPending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          正在读取记录…
        </p>
      ) : !records.data.records.length ? (
        <p className="p-4 text-sm text-muted-foreground">尚未建立记录。</p>
      ) : (
        <ul className="divide-y">
          {records.data.records.slice(0, 5).map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-start justify-between gap-2 px-4 py-3 sm:px-5"
            >
              <div className="min-w-0">
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto justify-start px-0 text-left wrap-anywhere whitespace-normal"
                  asChild
                >
                  <a href={recordHref(reader.name, row.id)}>{String(row[primary] ?? row.id)}</a>
                </Button>
                <dl className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {fields.map(([key, field]) => (
                    <div key={key} className="flex min-w-0 flex-wrap gap-1">
                      <dt>{field.title}</dt>
                      <dd className="wrap-anywhere">{displayValue(field, row[key])}</dd>
                    </div>
                  ))}
                </dl>
              </div>
              {stateField && (
                <StatusBadge>
                  {displayValue(reader.outputSchema?.properties[stateField], row[stateField])}
                </StatusBadge>
              )}
            </li>
          ))}
        </ul>
      )}
    </Surface>
  );
}

function TaskQueue({
  queues,
  scope,
  generation,
  queueHref,
  recordHref,
}: {
  queues: WorkQueue[];
  scope: string;
  generation: string;
  queueHref: (queue: WorkQueue) => string;
  recordHref: (reader: string, id: string | number, queue: WorkQueue) => string;
}) {
  const [selection, setSelection] = useState<string>();
  const results = useQueries({
    queries: queues.map(({ reader, state }) => ({
      queryKey: ["queue", scope, generation, reader.name, state],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readJSON<QueuePage>(
          `/api/collections/${encodeURIComponent(reader.name)}?${new URLSearchParams({ state })}`,
          signal,
        ),
    })),
  });
  const matches = queues.map((queue, index) => ({ queue, result: results[index] }));
  const active =
    matches.find(({ queue }) => queueId(queue) === selection) ??
    matches.find(({ result }) => !result?.isError && result?.data?.records.length) ??
    matches[0];
  const multipleEntities = new Set(queues.map(({ reader }) => reader.name)).size > 1;
  return (
    <Surface aria-label="待处理事项">
      <header className="flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5">
        <SurfaceTitle>
          <ClipboardList className="size-4 text-primary" aria-hidden />
          待处理事项
        </SurfaceTitle>
        {active && (
          <Button variant="ghost" size="sm" asChild>
            <a href={queueHref(active.queue)}>
              查看队列 <ArrowRight aria-hidden />
            </a>
          </Button>
        )}
      </header>
      {active ? (
        <Tabs value={queueId(active.queue)} onValueChange={setSelection} className="gap-0">
          <div className="overflow-x-auto border-b px-4 sm:px-5">
            <TabsList
              aria-label="按事项状态查看"
              variant="line"
              className="min-w-max justify-start"
            >
              {matches.map(({ queue, result }) => (
                <TabsTrigger key={queueId(queue)} value={queueId(queue)} className="flex-none">
                  {multipleEntities
                    ? `${entityOf(queue.reader)?.title ?? queue.reader.title} · `
                    : ""}
                  {queue.label}
                  {result?.data && !result.isError && (
                    <StatusBadge className="tabular-nums">
                      {result.data.records.length}
                      {result.data.nextCursor ? "+" : ""}
                    </StatusBadge>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {active.result && (
            <TabsContent value={queueId(active.queue)} key={queueId(active.queue)}>
              {active.result.isPending ? (
                <div
                  className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground"
                  role="status"
                >
                  <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />
                  正在读取事项…
                </div>
              ) : active.result.isError ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-7 text-sm"
                  role="alert"
                >
                  <span>{active.result.error.message}</span>
                  <Button size="sm" variant="outline" onClick={() => void active.result?.refetch()}>
                    重新读取
                  </Button>
                </div>
              ) : active.result.data.records.length ? (
                <ul className="divide-y">
                  {active.result.data.records.slice(0, 3).map((row) => {
                    const reader = active.queue.reader;
                    const entityTitle = entityOf(reader)?.title ?? reader.title;
                    const title = String(row[primaryKey(reader)] ?? row.id);
                    const fields = rowFields(reader).filter(([key]) => row[key] !== undefined);
                    return (
                      <li
                        key={row.id}
                        className="flex min-w-0 flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                      >
                        <div className="min-w-0 space-y-2">
                          <div>
                            <p className="text-xs text-muted-foreground">{entityTitle}</p>
                            <h3 className="wrap-anywhere font-semibold">{title}</h3>
                          </div>
                          {fields.length > 0 && (
                            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                              {fields.map(([key, field]) => (
                                <div
                                  key={key}
                                  className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                                >
                                  <dt className="text-xs text-muted-foreground">{field.title}</dt>
                                  <dd className="wrap-anywhere">{displayValue(field, row[key])}</dd>
                                </div>
                              ))}
                            </dl>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="lg"
                          className="min-h-11 w-full sm:w-auto"
                          asChild
                        >
                          <a
                            href={recordHref(reader.name, row.id, active.queue)}
                            aria-label={`查看并处理${entityTitle}：${title}`}
                          >
                            查看并处理 <ArrowRight aria-hidden />
                          </a>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <QueueEmpty title={`暂无${active.queue.label}事项`} />
              )}
            </TabsContent>
          )}
        </Tabs>
      ) : null}
    </Surface>
  );
}

function QueueEmpty({ title }: { title: string }) {
  return (
    <div
      role="status"
      className="flex min-h-40 flex-col items-center justify-center gap-3 px-5 py-7 text-center text-sm text-muted-foreground"
    >
      <Inbox className="size-5" aria-hidden />
      {title}
    </div>
  );
}

function BusinessEntries({ entries }: { entries: WorkspaceEntry[] }) {
  return (
    <Surface aria-labelledby="business-entries">
      <header className="flex min-h-16 items-center gap-3 border-b px-5 py-3">
        <Database className="size-5 shrink-0 text-primary" aria-hidden />
        <SurfaceTitle id="business-entries">业务入口</SurfaceTitle>
      </header>
      {entries.length ? (
        <ul className="divide-y">
          {entries.map((entry) => {
            const { icon: Icon, label } = entryKinds[entry.kind];
            return (
              <li key={entry.href}>
                <Button
                  variant="ghost"
                  className="h-auto min-h-14 w-full justify-start gap-3 px-5 py-3 text-left whitespace-normal"
                  asChild
                >
                  <a href={entry.href}>
                    <Icon aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-medium">{entry.title}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{label}</span>
                    </span>
                    <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </a>
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p role="status" className="px-5 py-6 text-sm text-muted-foreground">
          当前账号没有可用业务入口。
        </p>
      )}
    </Surface>
  );
}
