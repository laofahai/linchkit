import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  Separator,
} from "@linchkit/ui-kit/components";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, KeyRound, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { readJSON } from "./api";

type Delegation = {
  id: string;
  grants: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
};
type Page = { delegations: Delegation[]; nextCursor?: string };
type Target = { id: string; grants?: string[] };
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const dateLabel = (value: string) => dateFormat.format(new Date(value));

export function Delegations({
  scope,
  titles,
  issuedId,
  onRevoked,
}: {
  scope: string;
  titles: Map<string, string>;
  issuedId?: string;
  onRevoked: (id: string) => void;
}) {
  const client = useQueryClient();
  const queryKey = ["delegations", scope];
  const list = useInfiniteQuery({
    queryKey,
    initialPageParam: "",
    getNextPageParam: (page: Page) => page.nextCursor || undefined,
    queryFn: ({ pageParam, signal }) =>
      readJSON<Page>(
        pageParam
          ? `/api/delegations?${new URLSearchParams({ cursor: pageParam })}`
          : "/api/delegations",
        signal,
      ),
    staleTime: 0,
    gcTime: 0,
  });
  const opener = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [manual, setManual] = useState("");
  const [target, setTarget] = useState<Target>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [clock, setClock] = useState(Date.now);
  const rows = list.data?.pages.flatMap((page) => page.delegations) ?? [];
  const revokedIssued = rows.find((row) => row.id === issuedId && row.revokedAt)?.id;
  useEffect(() => {
    if (revokedIssued) onRevoked(revokedIssued);
  }, [revokedIssued, onRevoked]);
  const nextExpiry = Math.min(
    ...rows
      .filter((r) => !r.revokedAt)
      .map((r) => Date.parse(r.expiresAt))
      .filter((t) => t > clock),
  );
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(0, nextExpiry - Date.now() + 1),
    );
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);
  function confirm(next: Target) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFeedback("");
    setError("");
    setTarget(next);
  }
  async function revoke() {
    if (!target || saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/delegations/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        if (response.status === 404) {
          await client.invalidateQueries({ queryKey });
          throw Error("未找到可撤销的授权，请核对编号或刷新状态。");
        }
        if (response.status === 401) throw Error("登录已过期，请重新登录后核对。");
        throw Error(
          response.status === 403
            ? "当前账号无权撤销这项授权。"
            : "未能确认撤销结果，请刷新清单核对。",
        );
      }
      onRevoked(target.id);
      setManual("");
      setTarget(undefined);
      setFeedback("授权已撤销。");
      await client.invalidateQueries({ queryKey });
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能确认撤销结果，请刷新清单核对。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <Card role="region" aria-labelledby="delegations-title" className="min-w-0">
      <CardHeader>
        <CardTitle>
          <h2
            id="delegations-title"
            ref={heading}
            tabIndex={-1}
            className="flex items-center gap-2"
          >
            <KeyRound aria-hidden="true" className="size-4" />
            已签发的授权
          </h2>
        </CardTitle>
        <CardAction>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            <RefreshCw aria-hidden="true" />
            {list.isFetching && !list.isFetchingNextPage ? "正在刷新" : "刷新清单"}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-4">
        {list.isPending && <p role="status">正在读取授权…</p>}
        {list.isError && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              {list.isFetchNextPageError
                ? "未能读取更多授权，可重新加载。"
                : "无法刷新授权清单，请重试。"}
            </AlertDescription>
          </Alert>
        )}
        {list.isSuccess && rows.length === 0 && (
          <CardDescription role="status">尚未签发授权。新凭据会显示在这里。</CardDescription>
        )}
        {rows.length > 0 && (
          <ul className="max-h-96 space-y-3 overflow-y-auto">
            {rows.map((row, index) => {
              const status = row.revokedAt
                ? "已撤销"
                : Date.parse(row.expiresAt) <= clock
                  ? "已到期"
                  : "有效";
              return (
                <li key={row.id} className="grid gap-3">
                  {index > 0 && <Separator />}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <h3 className="break-words font-medium">
                        {row.grants
                          .slice(0, 2)
                          .map((grant) => titles.get(grant) ?? grant)
                          .join("、") || "无授权动作"}
                        {row.grants.length > 2 && ` 等 ${row.grants.length} 项`}
                      </h3>
                      <CardDescription>
                        {row.revokedAt
                          ? `撤销于 ${dateLabel(row.revokedAt)}`
                          : `到期于 ${dateLabel(row.expiresAt)}`}
                      </CardDescription>
                    </div>
                    <Badge variant={status === "有效" ? "default" : "outline"}>{status}</Badge>
                  </div>
                  <Collapsible>
                    <div className="flex flex-wrap items-center gap-2">
                      <CollapsibleTrigger asChild>
                        <Button type="button" size="sm" variant="ghost">
                          查看授权详情
                        </Button>
                      </CollapsibleTrigger>
                      {status === "有效" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => confirm(row)}
                        >
                          撤销授权
                        </Button>
                      )}
                    </div>
                    <CollapsibleContent className="grid gap-1 pt-2">
                      <p className="break-words">
                        签发时选定的动作 ·{" "}
                        {row.grants.map((grant) => titles.get(grant) ?? grant).join("、")}
                      </p>
                      <CardDescription>签发于 {dateLabel(row.createdAt)}</CardDescription>
                      {row.revokedAt && (
                        <CardDescription>到期于 {dateLabel(row.expiresAt)}</CardDescription>
                      )}
                      <CardDescription>
                        凭据编号 <code className="select-all break-all">{row.id}</code>
                      </CardDescription>
                    </CollapsibleContent>
                  </Collapsible>
                </li>
              );
            })}
          </ul>
        )}
        {list.hasNextPage && (
          <Button
            type="button"
            variant="outline"
            disabled={list.isFetching}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? "正在加载…" : "加载更多授权"}
          </Button>
        )}
        {feedback && <CardDescription role="status">{feedback}</CardDescription>}
      </CardContent>
      <CardFooter>
        <Collapsible className="w-full">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="sm">
              按凭据编号撤销
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <form
              className="flex flex-wrap items-end gap-2 pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                const id = manual.trim();
                if (id) confirm(rows.find((row) => row.id === id) ?? { id });
              }}
            >
              <div className="grid w-full max-w-sm gap-2">
                <Label htmlFor="delegation-id">凭据编号</Label>
                <Input
                  id="delegation-id"
                  name="id"
                  required
                  maxLength={36}
                  value={manual}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setManual(e.target.value)}
                />
              </div>
              <Button type="submit" variant="outline" disabled={!manual.trim()}>
                核对并撤销
              </Button>
            </form>
          </CollapsibleContent>
        </Collapsible>
      </CardFooter>
      <AlertDialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open && !saving) setTarget(undefined);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (opener.current?.isConnected ? opener.current : heading.current)?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>撤销这项授权？</AlertDialogTitle>
            <AlertDialogDescription>
              使用下列凭据的 CLI 和 Agent 将立即失去这项授权。再次连接时需要生成新凭据。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {target && (
            <div className="grid gap-2">
              <code className="select-all break-all">{target.id}</code>
              {target.grants && (
                <p>{target.grants.map((grant) => titles.get(grant) ?? grant).join("、")}</p>
              )}
            </div>
          )}
          {error && (
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={saving}
              onClick={() => void revoke()}
            >
              {saving ? "正在撤销…" : "确认撤销"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
