import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@linchkit/ui-kit/components";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Box, Braces, Cable, ChevronDown, CircleAlert, Search, Workflow } from "lucide-react";
import { useState } from "react";
import type { ActionSchema, EntityActionView } from "../core";
import { type CatalogOperation, entityOf, type Model, readJSON, type Session } from "./api";
import { DefinitionModules } from "./definition-modules";

type Entry = { id: string; title: string; entity?: EntityActionView; ops: CatalogOperation[] };
const types = { string: "文本", number: "数值", integer: "整数", boolean: "布尔值" };

function catalog(operations: CatalogOperation[]): Entry[] {
  const entries = new Map<string, Entry>();
  for (const op of operations) {
    const entity = entityOf(op);
    const id = entity?.name ?? "";
    const entry = entries.get(id);
    if (entry) entry.ops.push(op);
    else entries.set(id, { id, entity, title: entity?.title ?? "独立动作", ops: [op] });
  }
  return [...entries.values()];
}

function Schema({ schema, output = false }: { schema: ActionSchema; output?: boolean }) {
  const entries = Object.entries(schema.properties);
  if (!entries.length) return <CardDescription>无字段</CardDescription>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">字段</TableHead>
          <TableHead scope="col">类型</TableHead>
          <TableHead scope="col">约束与取值</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map(([key, field]) => {
          const labels = Object.entries(field["x-value-labels"] ?? {});
          return (
            <TableRow key={key}>
              <TableCell className="align-top whitespace-normal">
                <span className="block font-medium">{field.title}</span>
                <code className="wrap-anywhere text-xs text-muted-foreground">{key}</code>
              </TableCell>
              <TableCell className="align-top">
                {types[field.type]}
                <code className="block text-xs text-muted-foreground">{field.type}</code>
              </TableCell>
              <TableCell className="align-top whitespace-normal">
                <span>
                  {schema.required.includes(key)
                    ? output
                      ? "必返"
                      : "必填"
                    : output
                      ? "可省略"
                      : "选填"}
                </span>
                {field.minLength !== undefined && <div>最少 {field.minLength} 个字符</div>}
                {field.minimum !== undefined && <div>最小值 {field.minimum}</div>}
                {labels.map(([value, label]) => (
                  <div key={value}>
                    {label} <code className="text-muted-foreground">{value}</code>
                  </div>
                ))}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function Action({
  op,
  delegable,
  expanded,
}: {
  op: CatalogOperation;
  delegable: boolean;
  expanded: boolean;
}) {
  const entity = entityOf(op);
  const stateLabels =
    op.outputSchema?.properties[entity?.stateField ?? ""]?.["x-value-labels"] ?? {};
  return (
    <Collapsible defaultOpen={expanded} asChild>
      <Card size="sm">
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="mx-3 h-auto min-w-0 justify-between gap-3 py-2 text-left whitespace-normal"
          >
            <span className="min-w-0">
              <span className="block">{op.title}</span>
              <code className="block wrap-anywhere text-xs text-muted-foreground">{op.name}</code>
            </span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <CardContent className="grid gap-4">
            {op.description && <p>{op.description}</p>}
            {entity?.from && entity.to && (
              <p>
                {stateLabels[entity.from] ?? entity.from} → {stateLabels[entity.to] ?? entity.to}
              </p>
            )}
            <dl className="grid grid-cols-2 gap-2">
              <dt className="text-muted-foreground">网页</dt>
              <dd>{op.title}</dd>
              <dt className="text-muted-foreground">CLI</dt>
              <dd>
                {delegable ? (
                  <code className="wrap-anywhere select-all">bun v2/cli.ts --schema {op.name}</code>
                ) : (
                  "当前账号无法委托此动作"
                )}
              </dd>
              <dt className="text-muted-foreground">MCP 工具</dt>
              <dd>
                {delegable ? (
                  <code className="wrap-anywhere select-all">{op.name}</code>
                ) : (
                  "当前账号无法委托此动作"
                )}
              </dd>
            </dl>
            <div>
              <h4 className="mb-2 font-medium">输入</h4>
              <Schema schema={op.inputSchema} />
            </div>
            {op.outputSchema && (
              <div>
                <h4 className="mb-2 font-medium">输出</h4>
                <Schema schema={op.outputSchema} output />
              </div>
            )}
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button type="button" variant="link" size="sm">
                  查看动作定义 JSON
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <pre className="mt-2 max-h-80 overflow-auto text-xs">
                  <code>{JSON.stringify(op, null, 2)}</code>
                </pre>
              </CollapsibleContent>
            </Collapsible>
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}

function EntryDetail({
  entry,
  matched,
  grants,
  actionSearch,
}: {
  entry: Entry;
  matched: CatalogOperation[];
  grants: Set<string>;
  actionSearch: boolean;
}) {
  const entity = entry.entity;
  const entityReader = entity
    ? (entry.ops.find((op) => entityOf(op)?.role === "read") ??
      entry.ops.find((op) => op.outputSchema && entityOf(op)?.role !== "host_action"))
    : undefined;
  const schema = entityReader?.outputSchema;
  const transitions = entry.ops.filter((op) => entityOf(op)?.role === "transition");
  const labels = schema?.properties[entity?.stateField ?? ""]?.["x-value-labels"] ?? {};
  const states = [
    ...new Set([
      ...Object.keys(labels),
      ...entry.ops.flatMap((op) => {
        const view = entityOf(op);
        return [...(view?.states ?? []), view?.from, view?.to].filter(
          (state): state is string => !!state,
        );
      }),
    ]),
  ];
  const Icon = entity?.source === "host" ? Cable : entity ? Box : Braces;
  return (
    <Card id="catalog-detail" role="region" aria-labelledby="entry-title" className="min-w-0">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          <h2 id="entry-title">{entry.title}</h2>
          {entity && (
            <Badge variant="secondary">
              {entity.source === "native" ? "应用自管数据" : "宿主系统数据"}
            </Badge>
          )}
        </CardTitle>
        {entity && (
          <CardDescription>
            <code className="wrap-anywhere">{entity.name}</code>
          </CardDescription>
        )}
      </CardHeader>
      <CardContent>
        <Tabs
          key={entry.id + String(actionSearch)}
          defaultValue={actionSearch || !schema ? "actions" : "fields"}
        >
          <TabsList aria-label="定义详情">
            {schema && (
              <TabsTrigger value="fields">字段 {Object.keys(schema.properties).length}</TabsTrigger>
            )}
            <TabsTrigger value="actions">动作 {matched.length}</TabsTrigger>
            {(states.length > 0 || transitions.length > 0) && (
              <TabsTrigger value="workflow">工作流</TabsTrigger>
            )}
          </TabsList>
          {schema && (
            <TabsContent value="fields">
              <Schema schema={schema} output />
            </TabsContent>
          )}
          <TabsContent value="actions" className="min-w-0 space-y-2">
            {entry.ops.some((op) => grants.has(op.name)) && (
              <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="text-muted-foreground">MCP 资源</span>
                <code className="wrap-anywhere select-all">
                  {entity
                    ? `linchkit://app/entities/${encodeURIComponent(entity.name)}`
                    : "linchkit://app/catalog"}
                </code>
              </div>
            )}
            {matched.map((op) => (
              <Action
                key={`${op.name}:${matched.length === 1}`}
                op={op}
                delegable={grants.has(op.name)}
                expanded={matched.length === 1}
              />
            ))}
          </TabsContent>
          {(states.length > 0 || transitions.length > 0) && (
            <TabsContent value="workflow" className="space-y-4 text-sm">
              {entity?.stateField && (
                <p>
                  状态字段 <code>{entity.stateField}</code>
                </p>
              )}
              {states.length > 0 && (
                <ul className="flex flex-wrap gap-2" aria-label="可用状态">
                  {states.map((state) => (
                    <li key={state}>
                      <Badge variant="secondary">
                        {labels[state] ?? state}
                        {labels[state] && <code>{state}</code>}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
              {transitions.length ? (
                <ul className="grid gap-3">
                  {transitions.map((op) => {
                    const view = entityOf(op);
                    return (
                      <li key={op.name} className="grid gap-3">
                        <Separator />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="flex items-center gap-2">
                            <Workflow aria-hidden="true" className="size-4" />
                            {op.title}
                          </span>
                          {view?.from && view.to && (
                            <span>
                              {labels[view.from] ?? view.from} → {labels[view.to] ?? view.to}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground">当前账号没有可见的状态转换动作。</p>
              )}
            </TabsContent>
          )}
        </Tabs>
      </CardContent>
    </Card>
  );
}

export function Definition({ scope }: { scope: string }) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string>();
  const version = useQuery({
    queryKey: ["generation", scope],
    queryFn: ({ signal }) =>
      readJSON<Pick<Model, "version" | "generation">>("/api/model/version", signal),
    enabled: !!scope,
    refetchInterval: 1500,
  });
  const revision = version.data?.generation ?? version.data?.version;
  const model = useQuery({
    queryKey: ["model", scope, revision],
    queryFn: ({ signal }) => readJSON<Model>("/api/model", signal),
    enabled: !!version.data,
    placeholderData: (old, query) =>
      query?.queryKey[1] === scope ? keepPreviousData(old) : undefined,
  });
  const session = useQuery({
    queryKey: ["definition-grants", scope, revision],
    queryFn: ({ signal }) =>
      readJSON<Session & { kind: "session" | "agent"; delegableActions: string[] }>(
        "/api/session",
        signal,
      ),
    enabled: !!version.data,
  });
  const needle = search.trim().toLowerCase();
  const matches = (item: { name: string; title: string }) =>
    [item.name, item.title].some((v) => v.toLowerCase().includes(needle));
  const entries = catalog(model.data?.operations ?? []).flatMap((entry) => {
    const actionSearch = !!needle && !matches({ name: entry.id, title: entry.title });
    const matched = actionSearch ? entry.ops.filter(matches) : entry.ops;
    return matched.length ? [{ entry, matched, actionSearch }] : [];
  });
  const current = entries.find((item) => item.entry.id === selected) ?? entries[0];
  const failure = model.error || session.error || (version.error && !model.data);
  const canInspectComposition = session.data?.kind === "session" && session.data.role === "admin";
  return (
    <div id="definitions" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid w-full max-w-lg gap-2">
          <Label htmlFor="search">查找实体或动作</Label>
          <InputGroup>
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              id="search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="输入中文名称或技术标识"
              autoComplete="off"
            />
          </InputGroup>
        </div>
        {model.data && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <span id="name">{model.data.name}</span>
            <Badge id="version" variant="outline">
              版本 {model.data.version}
            </Badge>
          </p>
        )}
      </div>
      {!failure && revision && canInspectComposition && (
        <DefinitionModules scope={scope} revision={revision} />
      )}
      {failure ? (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>
            <p>暂时无法读取应用定义。</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void version.refetch();
                if (version.data) {
                  void model.refetch();
                  void session.refetch();
                }
              }}
            >
              重试
            </Button>
          </AlertDescription>
        </Alert>
      ) : !model.data || !session.data ? (
        <p role="status">正在读取应用定义…</p>
      ) : !current ? (
        <Alert role="status">
          <AlertDescription>
            {model.data.operations.length
              ? "没有匹配的实体或动作。"
              : "当前账号没有可见的动作定义。"}
          </AlertDescription>
        </Alert>
      ) : (
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-4">
          <Card className="hidden xl:flex">
            <CardHeader>
              <CardTitle>
                <h2>模型目录</h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <nav aria-label="模型目录" className="grid max-h-96 gap-1 overflow-auto p-1">
                {entries.map(({ entry, matched }) => (
                  <Button
                    key={entry.id}
                    type="button"
                    variant={current.entry.id === entry.id ? "secondary" : "ghost"}
                    aria-pressed={current.entry.id === entry.id}
                    aria-controls="catalog-detail"
                    onClick={() => setSelected(entry.id)}
                    className="h-auto min-w-0 justify-between py-2 text-left whitespace-normal"
                  >
                    <span className="min-w-0 wrap-anywhere">
                      {entry.title}
                      <code className="block text-xs text-muted-foreground">{entry.id}</code>
                    </span>
                    <Badge variant="outline">{matched.length} 动作</Badge>
                  </Button>
                ))}
              </nav>
            </CardContent>
          </Card>
          <div className="grid gap-2 xl:hidden">
            <Label htmlFor="catalog-entity">模型目录</Label>
            <Select
              value={`entry:${current.entry.id}`}
              onValueChange={(value) => setSelected(value.slice("entry:".length))}
            >
              <SelectTrigger id="catalog-entity">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {entries.map(({ entry, matched }) => (
                  <SelectItem key={entry.id} value={`entry:${entry.id}`}>
                    {entry.title} · {matched.length} 动作
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 xl:col-span-3">
            <EntryDetail {...current} grants={new Set(session.data.delegableActions)} />
          </div>
        </div>
      )}
    </div>
  );
}
