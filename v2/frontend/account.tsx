import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Label,
  Textarea,
} from "@linchkit/ui-kit/components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, KeyRound, RotateCw, ShieldCheck } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { ConnectionPaths, CopyButton } from "./account-connections";
import { Delegations } from "./account-delegations";
import { type CatalogOperation, entityOf, type Model, readJSON } from "./api";

type Credential = { id: string; token: string; expiresAt: string };
function IssuedCredential({
  credential,
  dismiss,
}: {
  credential: Credential;
  dismiss: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <Card size="sm" role="region" aria-labelledby="issued-credential-heading">
      <CardHeader>
        <CardTitle>
          <h3 id="issued-credential-heading">凭据已生成</h3>
        </CardTitle>
        <CardDescription>现在复制凭据并填入客户端。关闭后可在授权清单中管理它。</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {revealed && (
          <div className="grid gap-2">
            <Label htmlFor="delegation-token">连接凭据（仅本次显示）</Label>
            <Textarea
              id="delegation-token"
              className="font-mono"
              spellCheck={false}
              autoComplete="off"
              readOnly
              value={credential.token}
              rows={2}
            />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton label="复制凭据" text={credential.token} />
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={revealed}
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? "隐藏凭据" : "显示凭据"}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={dismiss}>
            已保存，关闭
          </Button>
        </div>
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="link" size="sm">
              查看凭据编号
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-wrap items-center gap-2 pt-2">
            <code className="select-all break-all">{credential.id}</code>
            <CopyButton label="复制编号" text={credential.id} />
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  );
}

function ScopedAccount({ scope, generation }: { scope: string; generation: string }) {
  const client = useQueryClient();
  const catalog = useQuery({
    queryKey: ["delegable-actions", scope, generation],
    queryFn: async ({ signal }) => {
      const [model, session] = await Promise.all([
        readJSON<Model>("/api/model", signal),
        readJSON<{ delegableActions: string[] }>("/api/session", signal),
      ]);
      const allowed = new Set(session.delegableActions);
      return model.operations.filter((op) => allowed.has(op.name));
    },
  });
  const [selected, setSelected] = useState<string[]>([]);
  const [issuing, setIssuing] = useState(false);
  const [credential, setCredential] = useState<Credential>();
  const [issueFeedback, setIssueFeedback] = useState("");
  useEffect(() => {
    if (!credential) return;
    const expires = Date.parse(credential.expiresAt);
    if (!Number.isFinite(expires)) return;
    const timer = window.setTimeout(
      () => setCredential(undefined),
      Math.max(0, expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [credential]);
  const groups = new Map<string, { title: string; operations: CatalogOperation[] }>();
  for (const operation of catalog.data ?? []) {
    const entity = entityOf(operation);
    const key = entity?.name ?? "";
    const group = groups.get(key) ?? { title: entity?.title ?? "应用动作", operations: [] };
    group.operations.push(operation);
    groups.set(key, group);
  }
  const grants = (catalog.data ?? [])
    .filter((op) => selected.includes(op.name))
    .map((op) => op.name);
  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issuing || !grants.length) return;
    setIssuing(true);
    setIssueFeedback("");
    try {
      const response = await fetch("/api/delegations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grants, ttlSeconds: 3600 }),
      });
      if (!response.ok) throw new Error();
      const issued: Credential = await response.json();
      setCredential(issued);
      void client.invalidateQueries({ queryKey: ["delegations", scope] });
    } catch {
      setIssueFeedback("未能生成授权，请确认登录状态后重试。");
    } finally {
      setIssuing(false);
    }
  }
  return (
    <div className="min-w-0 space-y-5">
      <ConnectionPaths />
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <form id="issue-delegation" onSubmit={issue} className="grid min-w-0 gap-4">
          <Card>
            <CardHeader>
              <CardTitle>
                <h2 className="flex items-center gap-2">
                  <ShieldCheck aria-hidden="true" className="size-4" />
                  签发新授权
                </h2>
              </CardTitle>
              <CardDescription>勾选允许客户端执行的动作。凭据一小时后到期。</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              {catalog.isPending ? (
                <p role="status">正在读取可委托的动作…</p>
              ) : catalog.isError ? (
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertDescription>
                    <p>无法读取可委托的动作。</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void catalog.refetch()}
                    >
                      <RotateCw aria-hidden="true" />
                      重试
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : !groups.size ? (
                <CardDescription>当前账号没有可委托给终端或 Agent 的动作。</CardDescription>
              ) : (
                <div className="max-h-96 space-y-4 overflow-y-auto p-1">
                  {Array.from(groups, ([key, group]) => (
                    <fieldset key={key} disabled={issuing}>
                      <legend className="mb-3 text-sm font-medium">{group.title}</legend>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {group.operations.map((op) => (
                          <div key={op.name} className="flex min-w-0 items-center gap-3 py-1">
                            <Checkbox
                              id={`grant-${op.name}`}
                              name="grant"
                              value={op.name}
                              checked={selected.includes(op.name)}
                              disabled={issuing}
                              onCheckedChange={(checked) => {
                                setSelected((current) =>
                                  checked === true
                                    ? [...current, op.name]
                                    : current.filter((name) => name !== op.name),
                                );
                              }}
                            />
                            <Label htmlFor={`grant-${op.name}`}>{op.title}</Label>
                          </div>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                </div>
              )}
              {issueFeedback && (
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertDescription>{issueFeedback}</AlertDescription>
                </Alert>
              )}
            </CardContent>
            <CardFooter className="flex-wrap gap-3">
              <CardDescription className="mr-auto">已选 {grants.length} 项动作</CardDescription>
              <Button type="submit" disabled={!grants.length || issuing || catalog.isError}>
                <KeyRound aria-hidden="true" />
                {issuing ? "正在生成…" : "生成凭据"}
              </Button>
            </CardFooter>
          </Card>
          {credential && (
            <IssuedCredential
              key={credential.id}
              credential={credential}
              dismiss={() => {
                setCredential(undefined);
                setIssueFeedback("");
              }}
            />
          )}
        </form>
        <Delegations
          scope={scope}
          issuedId={credential?.id}
          titles={new Map((catalog.data ?? []).map((op) => [op.name, op.title]))}
          onRevoked={(id) => {
            if (credential?.id === id) {
              setCredential(undefined);
              setIssueFeedback("");
            }
          }}
        />
      </div>
    </div>
  );
}

// Switching principals unmounts the form and discards its one-time secret.
export function Account({ scope, generation }: { scope: string; generation: string }) {
  return <ScopedAccount key={scope} scope={scope} generation={generation} />;
}
