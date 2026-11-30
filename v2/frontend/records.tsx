import {
  Alert,
  AlertDescription,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@linchkit/ui-kit/components";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ColumnDef, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FileText,
  History,
  Inbox,
  Link2,
  LoaderCircle,
  Plus,
  RefreshCw,
  SquarePen,
  Unplug,
  Workflow,
} from "lucide-react";
import { useMemo } from "react";
import type { ActionValue, InputField, Report } from "../core";
import { type CatalogOperation, readJSON, entityOf as view } from "./api";
import { StatusBadge, Surface, SurfaceTitle } from "./presentation";
import { primaryKey } from "./receipt";
import { displayRecordField as display, RecordPanels } from "./record-panels";

export { primaryKey };

type Row = Record<string, ActionValue> & { id: string | number };
type Page = { records: Row[]; nextCursor?: string };
type ReadProps = { reader: CatalogOperation; scope: string; generation?: string };

function State({ field, value }: { field?: InputField; value?: ActionValue }) {
  return <StatusBadge>{display(field, value)}</StatusBadge>;
}

function Loading() {
  return (
    <p role="status" className="flex items-center gap-2 px-6 py-10 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      正在读取记录…
    </p>
  );
}
function ReadError({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {error.message || "暂时无法读取记录。"}
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          <RefreshCw aria-hidden />
          重试
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export function RecordList({
  reader,
  scope,
  generation,
  state = "",
  creator,
  onCreate,
  recordHref,
  filterHref,
}: ReadProps & {
  state?: string;
  creator?: CatalogOperation;
  onCreate?: (op: CatalogOperation) => void;
  recordHref: (id: string | number) => string;
  filterHref: (state: string) => string;
}) {
  const entity = view(reader);
  const fields = reader.outputSchema?.properties;
  const primary = primaryKey(reader);
  const stateField = entity?.stateField;
  const labels = stateField && fields?.[stateField]?.["x-value-labels"];
  const query = useInfiniteQuery({
    queryKey: ["collections", scope, generation, reader.name, state],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (state) params.set("state", state);
      if (pageParam) params.set("cursor", pageParam);
      return readJSON<Page>(
        `/api/collections/${encodeURIComponent(reader.name)}?${params}`,
        signal,
      );
    },
    getNextPageParam: (page) => page.nextCursor || undefined,
  });
  const rows = useMemo(() => query.data?.pages.flatMap((page) => page.records) ?? [], [query.data]);
  const columns = useMemo<ColumnDef<Row>[]>(() => {
    const refs = new Set(entity?.relations?.map((r) => r.field));
    const keys = [
      primary,
      ...Object.keys(fields ?? {}).filter(
        (key) => key !== primary && key !== "revision" && key !== "id" && !refs.has(key),
      ),
    ];
    return keys.map((key) => ({
      id: key,
      header: fields?.[key]?.title ?? "记录编号",
      cell: ({ row }) =>
        key === primary ? (
          <Button
            variant="link"
            size="sm"
            className="h-auto max-w-full justify-start px-0 text-left break-words whitespace-normal"
            asChild
          >
            <a href={recordHref(row.original.id)}>
              {display(fields?.[key], row.original[key] ?? row.original.id)}
              <ChevronRight aria-hidden />
            </a>
          </Button>
        ) : key === stateField ? (
          <State field={fields?.[key]} value={row.original[key]} />
        ) : (
          display(fields?.[key], row.original[key])
        ),
    }));
  }, [entity, fields, primary, recordHref, stateField]);
  const mobileColumns = new Set([
    primary,
    stateField,
    columns.find((column) => column.id !== primary && column.id !== stateField)?.id,
  ]);
  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => String(row.id),
  });
  return (
    <Surface>
      <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-5">
        <SurfaceTitle>
          <ClipboardList className="size-5 text-muted-foreground" aria-hidden />
          {entity?.title ?? reader.title}记录
        </SurfaceTitle>
        {creator && onCreate && (
          <Button onClick={() => onCreate(creator)} type="button">
            <Plus aria-hidden />
            {creator.title}
          </Button>
        )}
      </header>
      {labels && (
        <nav aria-label="按记录状态筛选" className="flex flex-wrap gap-1 px-4 pb-3 sm:px-5">
          {[["", "全部"], ...Object.entries(labels)].map(([key, title]) => (
            <Button key={key} size="sm" variant={state === key ? "secondary" : "ghost"} asChild>
              <a href={filterHref(key ?? "")} aria-current={state === key ? "page" : undefined}>
                {title}
              </a>
            </Button>
          ))}
        </nav>
      )}
      {query.isPending ? (
        <Loading />
      ) : (
        <>
          {rows.length > 0 ? (
            <Table aria-label={entity?.title ?? reader.title}>
              <TableHeader className="border-y bg-muted/50">
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead
                        scope="col"
                        key={header.id}
                        className={`px-3 text-xs text-muted-foreground sm:px-5 ${mobileColumns.has(header.id) ? "" : "hidden sm:table-cell"}`}
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={`max-w-64 break-words px-3 py-3.5 whitespace-normal sm:px-5 ${mobileColumns.has(cell.column.id) ? "" : "hidden sm:table-cell"}`}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            !query.isError && (
              <div
                role="status"
                className="flex flex-col items-center gap-3 border-t px-5 py-12 text-sm text-muted-foreground"
              >
                <Inbox aria-hidden className="size-7" />
                {state ? "此状态下暂无记录" : "暂无记录"}
              </div>
            )
          )}
          {query.isError ? (
            <ReadError
              error={query.error}
              retry={() => {
                void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch());
              }}
            />
          ) : (
            query.hasNextPage && (
              <footer className="border-t p-3 text-center">
                <Button
                  variant="ghost"
                  onClick={() => void query.fetchNextPage()}
                  disabled={query.isFetchingNextPage}
                >
                  <ArrowDown aria-hidden />
                  {query.isFetchingNextPage ? "正在加载…" : "加载更多"}
                </Button>
              </footer>
            )
          )}
        </>
      )}
    </Surface>
  );
}

export function RecordDetail({
  reader,
  id,
  scope,
  generation,
  operations,
  backHref,
  backTitle,
  onAction,
  relationHref,
}: ReadProps & {
  id: string;
  operations: readonly CatalogOperation[];
  backHref: string;
  backTitle: string;
  onAction: (op: CatalogOperation, record: Record<string, ActionValue>) => void;
  relationHref: (reader: string, id: string | number) => string;
}) {
  const query = useQuery({
    queryKey: ["record", scope, generation, reader.name, id],
    queryFn: async ({ signal }) => {
      const result = await readJSON<{ report: Report }>(
        `/api/views/${encodeURIComponent(reader.name)}?${new URLSearchParams({ id })}`,
        signal,
      );
      const output = result.report?.output;
      if (
        !output ||
        typeof output !== "object" ||
        Array.isArray(output) ||
        !(typeof output.id === "number" || typeof output.id === "string") ||
        Object.values(output).some(
          (v) => typeof v !== "number" && typeof v !== "string" && typeof v !== "boolean",
        )
      )
        throw new Error("无法读取这条记录的内容。");
      return { report: result.report, row: output as Row };
    },
  });
  const entity = view(reader);
  const primary = primaryKey(reader);
  const fields = reader.outputSchema?.properties ?? {};
  const row = query.data?.row,
    report = query.data?.report;
  const stateKey = entity?.stateField;
  const state = stateKey && row?.[stateKey];
  const actions = operations.filter((op) => {
    const step = view(op);
    if (!row || !entity || step?.source !== entity.source || step.name !== entity.name)
      return false;
    if (step.role === "edit") return typeof state === "string" && step.states?.includes(state);
    if (step.role === "transition") return typeof state === "string" && step.from === state;
    return step.role === "host_action" && (!step.when || row[step.when.field] === step.when.equals);
  });
  const decisions = actions.filter((op) => view(op)?.role !== "edit");
  const primaryAction = decisions.length === 1 ? decisions[0] : undefined;
  const skip = new Set([
    "id",
    "revision",
    primary,
    stateKey,
    ...(entity?.recordPanels ?? []).flatMap((panel) => panel.fields),
    ...(report?.relations ?? []).flatMap((r) => [r.field, `${r.field}_label`]),
  ]);
  return (
    <section className="space-y-4">
      <Button variant="ghost" size="sm" asChild>
        <a href={backHref}>
          <ArrowLeft aria-hidden />
          返回{backTitle}
        </a>
      </Button>
      <Surface as="article">
        {query.isPending ? (
          <Loading />
        ) : query.isError ? (
          <ReadError error={query.error} retry={() => void query.refetch()} />
        ) : (
          row &&
          report && (
            <>
              <header className="flex flex-wrap items-start justify-between gap-4 border-b bg-muted/25 p-4 sm:p-5">
                <div className="min-w-0">
                  <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                    {entity?.source === "host" ? (
                      <Unplug aria-hidden className="size-4" />
                    ) : (
                      <FileText aria-hidden className="size-4" />
                    )}
                    {entity?.title ?? reader.title}
                    {entity?.source === "host" && <span className="border-l pl-2">外部系统</span>}
                  </p>
                  <h1 className="flex flex-wrap items-center gap-2.5 break-words text-xl font-semibold tracking-tight sm:text-2xl">
                    <span data-record-title>
                      {display(fields[primary], row[primary] ?? row.id)}
                    </span>
                    {stateKey && <State field={fields[stateKey]} value={row[stateKey]} />}
                  </h1>
                </div>
              </header>
              <div className={stateKey || entity?.source === "host" ? "grid md:grid-cols-3" : ""}>
                <div className="min-w-0 md:col-span-2">
                  <dl className="grid gap-x-6 gap-y-4 p-4 text-sm sm:grid-cols-2 sm:p-5 lg:grid-cols-2">
                    {Object.entries(fields)
                      .filter(([key]) => !skip.has(key) && Object.hasOwn(row, key))
                      .map(([key, field]) => (
                        <div key={key}>
                          <dt className="mb-1 text-xs font-medium text-muted-foreground">
                            {field.title}
                          </dt>
                          <dd className="break-words font-medium">{display(field, row[key])}</dd>
                        </div>
                      ))}
                    {report.relations?.map((rel) => (
                      <div key={rel.field}>
                        <dt className="mb-1 text-xs text-muted-foreground">{rel.title}</dt>
                        <dd>
                          {rel.status === "available" ? (
                            <Button
                              asChild
                              variant="link"
                              size="sm"
                              className="h-auto max-w-full justify-start px-0 text-left whitespace-normal"
                            >
                              <a href={relationHref(rel.reader, rel.id)}>
                                <Link2 aria-hidden />
                                {rel.label}
                              </a>
                            </Button>
                          ) : (
                            {
                              unset: "未选择",
                              unavailable: "当前无法查看",
                              unreachable: "业务系统暂时无法连接",
                            }[rel.status]
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {primary !== "id" && (
                    <Collapsible data-record-id className="border-t px-4 py-3 sm:px-5">
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm">
                          <ChevronDown aria-hidden />
                          记录编号
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent forceMount className="data-[state=closed]:hidden">
                        <code className="mt-2 block break-all text-xs">{row.id}</code>
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {Boolean(report.creationDifferences?.length) && (
                    <Collapsible
                      data-record-changes
                      defaultOpen={decisions.length > 0}
                      className="border-t px-4 py-3 sm:px-5"
                    >
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm">
                          <History aria-hidden />
                          与建单时相比{" "}
                          <span className="font-normal text-muted-foreground">
                            （{report.creationDifferences?.length} 项变更）
                          </span>
                          <ChevronDown aria-hidden />
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        <ul className="mt-3 space-y-2 text-sm">
                          {report.creationDifferences?.map((change) => (
                            <li
                              key={change.field}
                              data-record-change
                              className="flex flex-wrap items-center gap-2"
                            >
                              <span className="text-muted-foreground">{change.title}</span>
                              <del className="text-muted-foreground">
                                {display(fields[change.field], change.before)}
                              </del>
                              <ArrowRight aria-label="变更为" className="size-3" />
                              <span className="font-medium">
                                {display(fields[change.field], change.now)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </div>
                {(stateKey || entity?.source === "host") && (
                  <section
                    aria-label="可执行操作"
                    className="space-y-3 border-t p-4 md:border-t-0 md:border-l sm:p-5"
                  >
                    <h2 className="text-sm font-semibold">
                      {actions.length ? "可执行操作" : "当前处理状态"}
                    </h2>
                    {actions.length ? (
                      actions.map((op) => {
                        const step = view(op);
                        return (
                          <div key={op.name} className="flex flex-wrap items-center gap-2">
                            <Button
                              data-action-name={op.name}
                              type="button"
                              size="sm"
                              variant={op === primaryAction ? "default" : "outline"}
                              onClick={() => onAction(op, row)}
                            >
                              {step?.role === "edit" ? (
                                <SquarePen aria-hidden="true" />
                              ) : (
                                <Workflow aria-hidden="true" />
                              )}
                              {op.title}
                            </Button>
                            {step?.role === "transition" && step.to && (
                              <span className="text-xs leading-relaxed text-muted-foreground">
                                转为{display(fields[stateKey ?? ""], step.to)}
                              </span>
                            )}
                          </div>
                        );
                      })
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        当前账号在此状态下没有可执行操作。
                      </p>
                    )}
                  </section>
                )}
              </div>
              <RecordPanels panels={entity?.recordPanels ?? []} properties={fields} row={row} />
            </>
          )
        )}
      </Surface>
    </section>
  );
}
