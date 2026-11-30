import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Separator,
  Skeleton,
} from "@linchkit/ui-kit/components";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CircleAlert, ClipboardList, RefreshCw } from "lucide-react";
import type { Model } from "./api";
import {
  type Configuration,
  getReviewData,
  type InvestigationJob,
  jobHref,
  jobPattern,
  type RecentJob,
  type ReviewSession,
  when,
} from "./investigation-api";
import { ReviewDetails, ReviewError, ReviewStatus } from "./investigation-controls";
import { InvestigationEvidence } from "./investigation-evidence";
import { ReviewProposals } from "./investigation-proposals";

const failures = {
  source_unavailable: "调查时无法连接数据来源。",
  lease_expired: "处理调查的工作进程中断。",
  timeout: "调查超时。",
  invalid_evidence: "数据来源提供的证据未通过校验。",
  invalid_agent_result: "分析结果未通过校验。",
  execution_failed: "调查执行失败。",
};

export default function Investigations({ job }: { job?: string }) {
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => getReviewData<ReviewSession>("/api/session", signal),
  });
  return (
    <div className="grid min-w-0 gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">调查与变更</h1>
      {session.isPending ? (
        <Skeleton className="h-24" aria-label="正在读取调查记录" role="status" />
      ) : session.error ? (
        <ReviewError error={session.error} retry={() => void session.refetch()} />
      ) : session.data.canInvestigate ? (
        <InvestigationWorkspace session={session.data} job={job} />
      ) : (
        <Card role="region" aria-label="无权访问调查">
          <CardHeader>
            <CardTitle>
              <h2>没有查看调查的权限</h2>
            </CardTitle>
            <CardDescription>当前账号可以继续处理已授权的业务。</CardDescription>
          </CardHeader>
          <CardFooter>
            <Button asChild>
              <a href="/">返回工作台</a>
            </Button>
          </CardFooter>
        </Card>
      )}
    </div>
  );
}

function InvestigationWorkspace({ session, job }: { session: ReviewSession; job?: string }) {
  const scope = `${session.organization}/${session.principalId}/${session.role}`;
  const recent = useQuery({
    queryKey: ["investigations", scope, "recent"],
    queryFn: ({ signal }) => getReviewData<RecentJob[]>("/api/jobs", signal),
  });
  const selected = job ?? recent.data?.[0]?.id;
  return (
    <div className="grid min-w-0 items-start gap-6 xl:grid-cols-4">
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>
            <h2>最近调查</h2>
          </CardTitle>
        </CardHeader>
        <CardContent className="grid min-w-0 gap-3">
          {recent.isPending && (
            <Skeleton className="h-12" role="status" aria-label="正在读取最近调查" />
          )}
          {recent.error && <ReviewError error={recent.error} retry={() => void recent.refetch()} />}
          {recent.data?.length === 0 && <CardDescription>暂无调查记录。</CardDescription>}
          {!!recent.data?.length && (
            <nav aria-label="最近调查" className="max-h-40 overflow-y-auto xl:max-h-96">
              <ul className="grid gap-2">
                {recent.data.map((entry) => (
                  <li key={entry.id} className="min-w-0">
                    <Button
                      asChild
                      variant={entry.id === selected ? "secondary" : "ghost"}
                      className="h-auto w-full justify-start whitespace-normal"
                    >
                      <a
                        aria-current={entry.id === selected ? "page" : undefined}
                        href={jobHref(entry.id)}
                      >
                        <span className="grid min-w-0 gap-1 text-left">
                          <span className="line-clamp-2 wrap-break-word">{entry.question}</span>
                          <span className="flex flex-wrap items-center gap-2">
                            <time
                              dateTime={entry.createdAt}
                              className="text-xs text-muted-foreground"
                            >
                              {when(entry.createdAt)}
                            </time>
                            <ReviewStatus state={entry.status} />
                          </span>
                        </span>
                      </a>
                    </Button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </CardContent>
      </Card>
      <div id="detail" className="grid min-w-0 gap-6 xl:col-span-3">
        {selected ? (
          <JobDetail
            key={selected}
            id={selected}
            session={session}
            scope={scope}
            recent={recent.data ?? []}
          />
        ) : recent.data?.length === 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>
                <h2 className="flex items-center gap-2">
                  <ClipboardList className="size-4" /> 暂无调查记录
                </h2>
              </CardTitle>
              <CardDescription>调查完成后，发现、原始证据和后续变更会在这里显示。</CardDescription>
            </CardHeader>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

function JobDetail({
  id,
  session,
  scope,
  recent,
}: {
  id: string;
  session: ReviewSession;
  scope: string;
  recent: RecentJob[];
}) {
  const valid = jobPattern.test(id);
  const job = useQuery({
    queryKey: ["investigations", scope, "job", id],
    queryFn: ({ signal }) => getReviewData<InvestigationJob>(`/api/jobs/${id}`, signal),
    enabled: valid,
  });
  const model = useQuery({
    queryKey: ["investigations", scope, "model"],
    queryFn: ({ signal }) => getReviewData<Model>("/api/model", signal),
    enabled: !!job.data?.result?.evidence.some((entry) => entry.recordRef),
  });
  const eligible = job.data?.result?.status === "finding" && job.data.result.evidence.length > 0;
  const configuration = useQuery({
    queryKey: ["investigations", scope, "configuration"],
    queryFn: ({ signal }) =>
      getReviewData<{ resources: Configuration[] }>("/api/configuration", signal),
    enabled: eligible,
  });
  if (!valid) return <ReviewError error={new Error("调查链接中的任务编号无效。")} />;
  if (job.isPending)
    return <Skeleton className="h-40" role="status" aria-label="正在读取调查详情" />;
  if (job.error) return <ReviewError error={job.error} retry={() => void job.refetch()} />;

  const entry = job.data;
  const { result, request } = entry;
  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <ReviewStatus state={result?.status ?? entry.status} />
            <time dateTime={request.query.to} className="text-xs text-muted-foreground">
              取样截至 {when(request.query.to)}
            </time>
          </div>
          <CardTitle>
            <h2 className="wrap-break-word">{result?.summary ?? request.question}</h2>
          </CardTitle>
          {result?.status === "no_finding" && (
            <CardDescription>本次取样未发现需要提出变更的问题。</CardDescription>
          )}
        </CardHeader>
        <CardContent className="grid gap-3">
          {entry.error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertTitle>调查执行失败</AlertTitle>
              <AlertDescription>{failures[entry.error]}</AlertDescription>
            </Alert>
          )}
          {entry.status === "queued" && (
            <CardDescription>调查已排队。完成后，这里会显示结论和引用记录。</CardDescription>
          )}
          {entry.status === "running" && <CardDescription>正在核对业务记录。</CardDescription>}
          {entry.status === "cancelled" && <CardDescription>这次调查已取消。</CardDescription>}
          <Separator />
          <ReviewDetails title="查看调查问题和取样范围">
            <p className="wrap-break-word">{request.question}</p>
            <p className="text-muted-foreground wrap-break-word">数据来源 · {request.source}</p>
            <p className="text-muted-foreground">
              {when(request.query.from)} 至 {when(request.query.to)}（本地时间）
            </p>
            <p className="text-muted-foreground">最多取 {request.query.limit} 条记录</p>
          </ReviewDetails>
        </CardContent>
        {(entry.status === "running" || entry.status === "queued") && (
          <CardFooter>
            <Button disabled={job.isFetching} variant="outline" onClick={() => void job.refetch()}>
              <RefreshCw data-icon="inline-start" />
              刷新调查进度
            </Button>
          </CardFooter>
        )}
        {result && (
          <CardFooter className="flex-wrap gap-2">
            <Button asChild variant="outline">
              <a href="#evidence">
                查看证据 <ArrowRight data-icon="inline-end" />
              </a>
            </Button>
            {eligible && (
              <Button asChild variant="outline">
                <a href="#changes">
                  查看变更 <ArrowRight data-icon="inline-end" />
                </a>
              </Button>
            )}
          </CardFooter>
        )}
      </Card>
      {result && (
        <InvestigationEvidence
          result={result}
          scope={scope}
          atLimit={result.reviewedObservations === request.query.limit}
          model={model.data}
        />
      )}
      {eligible && (
        <ReviewProposals
          job={entry}
          scope={scope}
          session={session}
          recent={recent}
          resources={configuration.data?.resources}
          configurationError={configuration.error}
          retryConfiguration={() => void configuration.refetch()}
        />
      )}
    </>
  );
}
