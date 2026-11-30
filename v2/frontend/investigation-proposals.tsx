import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Separator,
  Skeleton,
} from "@linchkit/ui-kit/components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  type Configuration,
  compactTimes,
  type Execution,
  getReviewData,
  type InvestigationJob,
  kinds,
  type Proposal,
  postReviewData,
  proposalPath,
  proposalsPath,
  type RecentJob,
  type ReviewSession,
  targets,
  when,
} from "./investigation-api";
import {
  ConfirmReviewAction,
  ReviewDetails,
  ReviewError,
  ReviewStatus,
} from "./investigation-controls";
import { ProposalFollowup } from "./investigation-followup";
import { ProposalDraft } from "./investigation-proposal-draft";

export function ReviewProposals({
  job,
  scope,
  session,
  recent,
  resources,
  configurationError,
  retryConfiguration,
}: {
  job: InvestigationJob;
  scope: string;
  session: ReviewSession;
  recent: RecentJob[];
  resources?: Configuration[];
  configurationError: Error | null;
  retryConfiguration: () => void;
}) {
  const client = useQueryClient();
  const queryKey = ["investigations", scope, "proposals", job.id];
  const proposals = useQuery({
    queryKey,
    queryFn: ({ signal }) => getReviewData<Proposal[]>(proposalsPath(job.id), signal),
  });
  const [draftOpen, setDraftOpen] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey });

  return (
    <section
      id="changes"
      className="grid min-w-0 scroll-mt-16 gap-4"
      aria-labelledby="changes-title"
    >
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 id="changes-title">变更与效果</h2>
          </CardTitle>
          {proposals.data && (
            <CardDescription>
              {proposals.data.length
                ? `${proposals.data.length} 项提案`
                : "核对证据后，可以填写建议并说明如何判断有效。"}
            </CardDescription>
          )}
        </CardHeader>
        {proposals.isPending ? (
          <CardContent>
            <Skeleton className="h-10" role="status" aria-label="正在读取提案" />
          </CardContent>
        ) : proposals.error ? (
          <CardContent>
            <ReviewError error={proposals.error} retry={() => void proposals.refetch()} />
          </CardContent>
        ) : draftOpen && job.result ? (
          <CardContent className="grid gap-4">
            {!!configurationError && (
              <ReviewError error={configurationError} retry={retryConfiguration} />
            )}
            <ProposalDraft
              id={job.id}
              evidence={job.result.evidence}
              resources={resources ?? []}
              onSaved={async () => {
                await refresh();
                setDraftOpen(false);
              }}
            />
            <Button
              type="button"
              variant="ghost"
              onClick={() => setDraftOpen(false)}
              className="justify-self-start"
            >
              关闭提案表单
            </Button>
          </CardContent>
        ) : (
          <CardFooter>
            <Button type="button" onClick={() => setDraftOpen(true)}>
              根据这些证据提出变更
            </Button>
          </CardFooter>
        )}
      </Card>
      {proposals.data?.map((proposal) => (
        <ProposalCard
          key={proposal.id}
          proposal={proposal}
          job={job}
          scope={scope}
          session={session}
          recent={recent}
          title={
            resources?.find((item) => item.resource === proposal.change.resource)?.title ??
            proposal.change.resource
          }
          single={proposals.data.length === 1}
          refresh={refresh}
        />
      ))}
    </section>
  );
}

function ProposalCard({
  proposal,
  job,
  scope,
  session,
  recent,
  title,
  single,
  refresh,
}: {
  proposal: Proposal;
  job: InvestigationJob;
  scope: string;
  session: ReviewSession;
  recent: RecentJob[];
  title: string;
  single: boolean;
  refresh: () => Promise<void>;
}) {
  const { change, status } = proposal;
  const canDecide = status === "pending" && session.reviewTargets.includes(change.target);
  async function decide(decision: "approved" | "rejected") {
    await postReviewData(proposalPath(proposal.id, "decision"), { decision });
    await refresh();
  }
  return (
    <article className="min-w-0">
      <Card>
        <CardHeader>
          <CardTitle>
            <h3 className="wrap-break-word">{title}</h3>
          </CardTitle>
          <CardDescription>
            {targets[change.target]} · {kinds[change.kind]}
          </CardDescription>
          <CardAction>
            <ReviewStatus state={status} />
          </CardAction>
        </CardHeader>
        <CardContent className="grid min-w-0 gap-4">
          <ReviewDetails title="变更内容和预期效果" defaultOpen={single || status === "pending"}>
            <pre className="whitespace-pre-wrap wrap-break-word">{change.diff}</pre>
            <p>
              <strong>预期效果</strong>
            </p>
            <p className="wrap-break-word">{change.expected}</p>
          </ReviewDetails>
          <ReviewDetails title={`提案依据（${proposal.evidence.length} 条）`}>
            <ul className="grid gap-2">
              {proposal.evidence.map((entry) => (
                <li className="wrap-break-word" key={entry.id}>
                  {compactTimes(entry.summary)}
                </li>
              ))}
            </ul>
            <CardDescription className="wrap-break-word">
              提案基于版本 {change.baseRevision}
            </CardDescription>
          </ReviewDetails>
          {change.operation && status === "pending" && (
            <CardDescription>
              批准后可将“{title}”由 {change.operation.before} 调为 {change.operation.after}。
            </CardDescription>
          )}
          {status === "pending" && !canDecide && (
            <CardDescription>等待有权审批“{targets[change.target]}”变更的人处理。</CardDescription>
          )}
          {status === "rejected" && (
            <CardDescription>此项变更已结束。如有新的依据，可以另提变更。</CardDescription>
          )}
          {status === "approved" && (
            <>
              <Separator />
              {change.operation && (
                <ConfigurationExecution
                  proposal={proposal}
                  scope={scope}
                  session={session}
                  title={title}
                />
              )}
              {session.supportsProposalFollowup ? (
                <ProposalFollowup proposal={proposal} job={job} scope={scope} recent={recent} />
              ) : (
                <CardDescription>
                  请由{targets[change.target]}的负责人执行，再按预期效果复查。
                </CardDescription>
              )}
            </>
          )}
        </CardContent>
        {canDecide && (
          <CardFooter className="flex-wrap gap-2">
            <ConfirmReviewAction
              title="批准这项变更"
              description={`批准“${title}”的提案后，执行负责人可以继续处理。`}
              onConfirm={() => decide("approved")}
            />
            <ConfirmReviewAction
              danger
              title="驳回"
              description={`驳回后，这项关于“${title}”的提案结束。`}
              onConfirm={() => decide("rejected")}
            />
          </CardFooter>
        )}
      </Card>
    </article>
  );
}

function ConfigurationExecution({
  proposal,
  scope,
  session,
  title,
}: {
  proposal: Proposal;
  scope: string;
  session: ReviewSession;
  title: string;
}) {
  const client = useQueryClient();
  const execution = useQuery({
    queryKey: ["investigations", scope, "execution", proposal.id],
    queryFn: ({ signal }) =>
      getReviewData<Execution>(proposalPath(proposal.id, "execution"), signal),
  });
  if (execution.isPending)
    return <Skeleton className="h-10" role="status" aria-label="正在核对配置" />;
  if (execution.error)
    return <ReviewError error={execution.error} retry={() => void execution.refetch()} />;
  const { receipt, current } = execution.data;
  const operation = proposal.change.operation;
  if (receipt) {
    return (
      <CardDescription>
        {when(receipt.appliedAt)} 已将配置由 {receipt.before} 调为 {receipt.after}。 当前有效值为{" "}
        {current?.value ?? "未知"}。
      </CardDescription>
    );
  }
  if (
    !current ||
    current.value !== operation?.before ||
    current.revision !== proposal.change.baseRevision
  )
    return <CardDescription>配置基线已变化或资源已停用，需要重新提案。</CardDescription>;
  return (
    <div className="grid justify-items-start gap-2">
      <CardDescription>已批准，等待执行。</CardDescription>
      {session.canApplyConfiguration && (
        <ConfirmReviewAction
          title="执行已批准的配置"
          description={`将“${title}”由 ${operation.before} 调为 ${operation.after}。`}
          onConfirm={async () => {
            await postReviewData(proposalPath(proposal.id, "apply"), {});
            await Promise.all([
              client.invalidateQueries({ queryKey: ["investigations", scope] }),
              client.invalidateQueries({ queryKey: ["reminders", scope] }),
            ]);
          }}
        />
      )}
    </div>
  );
}
