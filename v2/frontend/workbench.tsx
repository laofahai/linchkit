import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@linchkit/ui-kit/components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  ClipboardList,
  FileText,
  Link2,
  LoaderCircle,
  Plus,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { ActionValue, Report } from "../core";
import { type CatalogOperation, entityOf, type Model, readJSON, type Session } from "./api";
import type { WorkSearch } from "./main";
import { HostLookup } from "./overview";
import { ActionReceipt } from "./receipt";
import { RecordDetail, RecordList } from "./records";
import { WorkspaceShell } from "./shell";
import { NavGroup } from "./workbench-navigation";
import { WorkspaceOverview } from "./workspace-overview";

function href(search: WorkSearch): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) if (value) params.set(key, value);
  return params.size ? `/?${params}` : "/";
}

type Editor = {
  operation: CatalogOperation;
  model: Model;
  record?: Record<string, ActionValue>;
};
const ActionForm = lazy(() =>
  import("./action-form").then(({ ActionForm }) => ({ default: ActionForm })),
);
const FlowReceipt = lazy(() =>
  import("./flow-receipt").then(({ FlowReceipt }) => ({ default: FlowReceipt })),
);
const Account = lazy(() => import("./account").then(({ Account }) => ({ default: Account })));
const Definition = lazy(() =>
  import("./definition").then(({ Definition }) => ({ default: Definition })),
);

const stateLabels = (op: CatalogOperation) =>
  op.outputSchema?.properties[entityOf(op)?.stateField ?? ""]?.["x-value-labels"] ?? {};

export function Workbench({
  search,
  section,
}: {
  search: WorkSearch;
  section?: "definition" | "account";
}) {
  const client = useQueryClient();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => readJSON<Session>("/api/session", signal),
  });
  const actorScope = session.data && `${session.data.organization}/${session.data.principalId}`;
  const scope = actorScope ? `${actorScope}/${session.data?.role}` : "";
  const version = useQuery({
    queryKey: ["generation", scope],
    queryFn: ({ signal }) =>
      readJSON<Pick<Model, "version" | "generation">>("/api/model/version", signal),
    enabled: !!scope,
    refetchInterval: 1500,
  });
  const model = useQuery({
    queryKey: ["model", scope, version.data?.generation ?? version.data?.version],
    queryFn: ({ signal }) => readJSON<Model>("/api/model", signal),
    enabled: !!version.data,
  });
  const [catalog, setActive] = useState<Model>();
  const active = catalog?.actorScope === actorScope ? catalog : undefined;
  const [editor, setEditor] = useState<Editor>();
  const editing = useRef<Editor | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const actionTrigger = useRef<HTMLElement | null>(null);
  const [receipt, setReceipt] = useState<{ report: Report; operation: CatalogOperation }>();
  const changed = !!(
    active &&
    version.data &&
    (version.data.generation ?? version.data.version) !== (active.generation ?? active.version)
  );
  useEffect(() => {
    const next = model.data;
    if (
      next &&
      actorScope &&
      !editor &&
      !dirty &&
      (!next.actorScope || next.actorScope === actorScope)
    )
      setActive({ ...next, actorScope });
  }, [model.data, actorScope, editor, dirty]);
  const operations = active?.operations ?? [];
  const readers = operations.filter((op) => entityOf(op)?.role === "read");
  const lists = readers.filter((op) => entityOf(op)?.source === "native");
  const hosts = readers.filter((op) => entityOf(op)?.source === "host");
  const tasks = operations.filter((op) => {
    const view = entityOf(op);
    if (view?.source === "native")
      return !lists.some((reader) => entityOf(reader)?.name === view.name);
    return view?.role !== "read";
  });
  const queues = lists.flatMap((reader) => {
    const states = new Set(
      operations
        .filter((op) => {
          const e = entityOf(op);
          return (
            e?.name === entityOf(reader)?.name && e?.source === "native" && e?.role === "transition"
          );
        })
        .map((op) => entityOf(op)?.from)
        .filter((state): state is string => !!state),
    );
    return [...states].map((state) => ({
      reader,
      state,
      label: stateLabels(reader)[state] ?? state,
    }));
  });
  const selectedList = lists.find((op) => op.name === search.list);
  const selectedReader = readers.find((op) => op.name === search.view);
  const selectedTask = [...hosts, ...tasks].find((op) => op.name === search.task);
  const activeFlow = selectedTask?._meta?.["linchkit/flow"];
  const receiptFlow = receipt?.operation._meta?.["linchkit/flow"];
  const visibleReceipt = receiptFlow && receiptFlow.name !== activeFlow?.name ? undefined : receipt;
  const navTasks = tasks.filter((op) => {
    const flow = op._meta?.["linchkit/flow"];
    return (
      (flow?.role !== "advance" && flow?.role !== "takeover") ||
      !tasks.some(
        (item) =>
          item._meta?.["linchkit/flow"]?.name === flow.name &&
          item._meta?.["linchkit/flow"]?.role === "read",
      )
    );
  });

  const back = { list: search.list, state: search.state, task: search.task };
  const isHome = !section && !search.list && !search.view && !search.task;
  const selectedEntity = selectedList ? entityOf(selectedList) : undefined;
  const selectedState =
    selectedList && search.state ? stateLabels(selectedList)[search.state] : undefined;
  const title =
    section === "definition"
      ? "应用定义"
      : section === "account"
        ? "连接与授权"
        : search.view
          ? ((selectedReader ? entityOf(selectedReader)?.title : undefined) ?? "记录详情")
          : selectedList
            ? [selectedEntity?.title ?? selectedList.title, selectedState]
                .filter(Boolean)
                .join(" · ")
            : (activeFlow?.title ?? selectedTask?.title ?? active?.name ?? "工作台");
  const generation = active?.generation ?? active?.version;
  const creators = operations.filter((op) => entityOf(op)?.role === "create");
  const primaryCreator = creators.length === 1 ? creators[0] : undefined;
  const recordHref = (reader: string, id: string | number, returnTo = back) =>
    href({ ...returnTo, view: reader, id: String(id) });
  const open = (operation: CatalogOperation, record?: Record<string, ActionValue>) => {
    if (!active) return;
    actionTrigger.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    editing.current = { operation, record, model: active };
    setEditor(editing.current);
  };
  function closeEditor() {
    editing.current = undefined;
    setEditor(undefined);
    setDirty(false);
  }

  async function completed(report: Report, source: Editor) {
    const ownsDialog = editing.current === source;
    if (ownsDialog) closeEditor();
    const { operation } = source;
    setReceipt({ report, operation });
    await client.invalidateQueries();
    if (ownsDialog && !editing.current && entityOf(operation)?.role === "create") {
      const reader = readers.find((item) => entityOf(item)?.name === entityOf(operation)?.name);
      if (reader) location.assign(recordHref(reader.name, report.record));
    }
  }

  return (
    <WorkspaceShell
      appName={active?.name}
      organization={session.data?.organization}
      canInvestigate={session.data?.canInvestigate}
      section={section}
      businessNav={
        <>
          <NavGroup
            label="待处理队列"
            icon={ClipboardList}
            links={queues.map(({ reader, state, label }) => ({
              text: `${entityOf(reader)?.title} · ${label}`,
              search: { list: reader.name, state },
              active: search.list === reader.name && search.state === state,
            }))}
          />
          <NavGroup
            label="业务记录"
            icon={FileText}
            links={lists.map((op) => ({
              text: entityOf(op)?.title ?? op.title,
              search: { list: op.name },
              active: search.list === op.name && !search.state,
            }))}
          />
          <NavGroup
            label="外部系统"
            icon={Link2}
            links={hosts.map((op) => ({
              text: entityOf(op)?.title ?? op.title,
              search: { task: op.name },
              active: search.task === op.name,
            }))}
          />
          <NavGroup
            label="业务工具"
            icon={Wrench}
            links={navTasks.map((op) => ({
              text: op.title,
              search: { task: op.name },
              active: search.task === op.name,
            }))}
          />
        </>
      }
    >
      <main
        id="content"
        tabIndex={-1}
        className="min-w-0 space-y-6 px-4 pt-6 pb-12 sm:px-6 sm:pt-8 lg:px-10"
      >
        {!(search.view && selectedReader && search.id) && (
          <header
            className={
              isHome
                ? "flex min-h-14 flex-wrap items-center justify-between gap-4 pb-2"
                : "flex flex-wrap items-center justify-between gap-4 pb-1"
            }
          >
            <h1 className="min-w-0 break-words text-2xl font-semibold tracking-tight sm:text-3xl">
              {title}
            </h1>
            {isHome && primaryCreator && (
              <Button className="shrink-0" type="button" onClick={() => open(primaryCreator)}>
                <Plus aria-hidden />
                {primaryCreator.title}
              </Button>
            )}
          </header>
        )}
        {visibleReceipt &&
          (receiptFlow ? (
            <Suspense fallback={<p role="status">正在读取流程回执…</p>}>
              <FlowReceipt {...visibleReceipt} operations={operations} onAction={open} />
            </Suspense>
          ) : (
            <ActionReceipt {...visibleReceipt} />
          ))}
        {changed && (editor || dirty) && (
          <p role="status">模型已更新。已保留表单输入，完成核对后再继续。</p>
        )}
        {!active ? (
          <Alert role="status">
            {session.error || version.error || model.error ? (
              <AlertTriangle className="size-4" aria-hidden />
            ) : (
              <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
            )}
            <AlertDescription>
              {session.error?.message ??
                version.error?.message ??
                model.error?.message ??
                "正在读取应用…"}
            </AlertDescription>
          </Alert>
        ) : section === "definition" ? (
          <Suspense fallback={<p role="status">正在加载应用定义…</p>}>
            <Definition scope={scope} />
          </Suspense>
        ) : section === "account" ? (
          <Suspense fallback={<p role="status">正在加载授权设置…</p>}>
            <Account scope={scope} generation={active.generation ?? active.version} />
          </Suspense>
        ) : search.view ? (
          selectedReader && search.id ? (
            <RecordDetail
              reader={selectedReader}
              id={search.id}
              operations={operations}
              scope={scope}
              generation={generation}
              backHref={href(back)}
              backTitle={
                selectedList
                  ? `${entityOf(selectedList)?.title}${search.state ? ` · ${stateLabels(selectedList)[search.state] ?? search.state}` : ""}`
                  : (selectedTask?.title ?? "工作台")
              }
              onAction={open}
              relationHref={recordHref}
            />
          ) : (
            <Unavailable />
          )
        ) : search.task ? (
          selectedTask ? (
            hosts.includes(selectedTask) ? (
              <HostLookup
                reader={selectedTask}
                operations={operations}
                scope={scope}
                generation={generation}
                recordHref={(id) => recordHref(selectedTask.name, id)}
              />
            ) : activeFlow && activeFlow.role !== "read" && visibleReceipt && receiptFlow ? null : (
              <section className="max-w-xl">
                <Card>
                  <CardContent className="space-y-3">
                    {selectedTask.description && (
                      <p className="text-muted-foreground">{selectedTask.description}</p>
                    )}
                    <Button onClick={() => open(selectedTask)}>
                      <ArrowUpRight aria-hidden />
                      {selectedTask.title}
                    </Button>
                  </CardContent>
                </Card>
              </section>
            )
          ) : (
            <Unavailable />
          )
        ) : selectedList ? (
          <RecordList
            key={selectedList.name}
            reader={selectedList}
            state={search.state}
            scope={scope}
            generation={generation}
            creator={creators.find((op) => entityOf(op)?.name === selectedEntity?.name)}
            onCreate={open}
            recordHref={(id) => recordHref(selectedList.name, id)}
            filterHref={(state) => href({ list: selectedList.name, state })}
          />
        ) : search.list ? (
          <Unavailable />
        ) : (
          <WorkspaceOverview
            queues={queues}
            readers={lists}
            entries={[
              ...lists.map((op) => ({
                title: entityOf(op)?.title ?? op.title,
                href: href({ list: op.name }),
                kind: "native" as const,
              })),
              ...hosts.map((op) => ({
                title: entityOf(op)?.title ?? op.title,
                href: href({ task: op.name }),
                kind: "host" as const,
              })),
              ...navTasks.map((op) => ({
                title: op.title,
                href: href({ task: op.name }),
                kind: "action" as const,
              })),
            ]}
            scope={scope}
            generation={generation ?? active.version}
            canInvestigate={!!session.data?.canInvestigate}
            queueHref={({ reader, state }) => href({ list: reader.name, state })}
            recordHref={(reader, id, queue) =>
              recordHref(
                reader,
                id,
                queue ? { list: reader, state: queue.state, task: undefined } : back,
              )
            }
          />
        )}
      </main>
      {editor && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeEditor();
          }}
        >
          <DialogContent
            className="max-h-5/6 overflow-auto sm:max-w-lg"
            onCloseAutoFocus={(event) => {
              if (actionTrigger.current?.isConnected) {
                event.preventDefault();
                actionTrigger.current.focus();
              }
            }}
            onInteractOutside={(event) => {
              if (dirty) event.preventDefault();
            }}
          >
            <DialogHeader>
              <DialogTitle>{editor.operation.title}</DialogTitle>
              <DialogDescription
                className={
                  entityOf(editor.operation)?.role === "transition" ? "sr-only" : undefined
                }
              >
                {entityOf(editor.operation)?.role === "transition"
                  ? "请核对操作对象和变更后的状态。"
                  : editor.operation.description}
              </DialogDescription>
            </DialogHeader>
            {changed && (
              <Alert data-model-update-pending="" role="status">
                <AlertTriangle aria-hidden />
                <AlertDescription>
                  模型已更新。已保留此次输入，提交时会重新校验版本。
                </AlertDescription>
              </Alert>
            )}
            <Suspense fallback={<p role="status">正在加载表单…</p>}>
              <ActionForm
                operation={editor.operation}
                model={editor.model}
                record={editor.record}
                onCancel={closeEditor}
                onDirtyChange={setDirty}
                onFailure={(code) => {
                  if (code === "identity_changed") {
                    void client.invalidateQueries({ queryKey: ["session"] });
                    void client.invalidateQueries({ queryKey: ["model"] });
                  }
                  if (
                    ["record_stale", "invalid_transition", "host_outcome_unverified"].includes(code)
                  ) {
                    void client.invalidateQueries({
                      predicate: (query) =>
                        ["record", "collections", "queue", "reminders"].includes(
                          String(query.queryKey[0]),
                        ),
                    });
                  }
                }}
                onSuccess={(report) => void completed(report, editor)}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      )}
    </WorkspaceShell>
  );
}

function Unavailable() {
  return (
    <Alert role="status">
      <Boxes aria-hidden />
      <AlertDescription>当前账号无法访问此工作项。</AlertDescription>
    </Alert>
  );
}
