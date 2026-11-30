import {
  Badge,
  Button,
  CardDescription,
  Input,
  Label,
  Separator,
  Skeleton,
  Textarea,
} from "@linchkit/ui-kit/components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { type FormEvent, Fragment, useId, useState } from "react";
import type { Observation } from "../background/investigation";
import {
  assessments,
  compactTimes,
  type Followup,
  getReviewData,
  type InvestigationJob,
  jobHref,
  jobPattern,
  type Proposal,
  postReviewData,
  proposalPath,
  type RecentJob,
  type Review,
  when,
} from "./investigation-api";
import {
  EvidenceChoices,
  ReviewDetails,
  ReviewError,
  ReviewSelect,
} from "./investigation-controls";

export function ProposalFollowup({
  proposal,
  job,
  scope,
  recent,
}: {
  proposal: Proposal;
  job: InvestigationJob;
  scope: string;
  recent: RecentJob[];
}) {
  const client = useQueryClient();
  const queryKey = ["investigations", scope, "followup", proposal.id];
  const followup = useQuery({
    queryKey,
    queryFn: ({ signal }) => getReviewData<Followup>(proposalPath(proposal.id, "followup"), signal),
  });
  if (followup.isPending)
    return <Skeleton className="h-12" role="status" aria-label="正在读取复查进度" />;
  if (followup.error)
    return <ReviewError error={followup.error} retry={() => void followup.refetch()} />;

  const state = followup.data;
  const { delivery } = state;
  const reviews = state.reviews ?? (state.review ? [state.review] : []);
  return (
    <section className="grid min-w-0 gap-4" aria-label="变更处理进度">
      <div className="flex flex-wrap gap-2">
        <Badge variant="secondary">审批 · 已批准</Badge>
        <Badge variant="secondary">
          执行 · {delivery ? "已执行" : proposal.change.operation ? "待执行" : "待登记"}
        </Badge>
        <Badge variant="secondary">
          效果 · {reviews[0] ? assessments[reviews[0].assessment] : "待复查"}
        </Badge>
      </div>
      {delivery?.kind === "manual" && (
        <div className="space-y-2">
          <h4 className="font-medium">已登记执行回执</h4>
          <p className="wrap-break-word">
            {when(delivery.appliedAt)} · {delivery.summary}
          </p>
          <CardDescription className="wrap-break-word">
            执行凭据 · {delivery.reference}
          </CardDescription>
        </div>
      )}
      {reviews.map((review) => (
        <Fragment key={review.jobId}>
          <Separator />
          <CompletedReview review={review} scope={scope} />
        </Fragment>
      ))}
      {!delivery && !proposal.change.operation && (
        <>
          <h4 className="font-medium">等待执行回执</h4>
          {state.canDeliver ? (
            <DeliveryForm
              proposal={proposal}
              onSaved={() => client.invalidateQueries({ queryKey })}
            />
          ) : (
            <CardDescription>等待执行负责人登记实际改动和执行凭据。</CardDescription>
          )}
        </>
      )}
      {delivery && (
        <>
          {!reviews.length && <h4 className="font-medium">等待业务效果复查</h4>}
          {state.canReview ? (
            <SampleForm
              key={reviews[0]?.jobId ?? proposal.id}
              proposal={proposal}
              job={job}
              scope={scope}
              recent={recent}
              reviews={reviews}
              appliedAt={delivery.appliedAt}
              onSaved={() => client.invalidateQueries({ queryKey })}
            />
          ) : !reviews.length ? (
            <CardDescription>由另一位有调查权限的人员核对执行后的业务记录。</CardDescription>
          ) : null}
        </>
      )}
    </section>
  );
}

function DeliveryForm({ proposal, onSaved }: { proposal: Proposal; onSaved: () => Promise<void> }) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    setError(undefined);
    setPending(true);
    try {
      await postReviewData(proposalPath(proposal.id, "delivery"), Object.fromEntries(form));
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("暂时无法登记执行回执。"));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor={`${id}-summary`}>实际改了什么</Label>
        <Textarea
          id={`${id}-summary`}
          name="summary"
          maxLength={2000}
          disabled={pending}
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-reference`}>执行凭据（工单编号、发布版本或文档链接）</Label>
        <Input
          id={`${id}-reference`}
          name="reference"
          maxLength={500}
          disabled={pending}
          required
        />
      </div>
      {error && <ReviewError error={error} />}
      <Button type="submit" disabled={pending} className="justify-self-start">
        {pending ? "正在登记…" : "登记执行回执"}
      </Button>
    </form>
  );
}

function CompletedReview({ review, scope }: { review: Review; scope: string }) {
  const [opened, setOpened] = useState(false);
  const sample = useQuery({
    queryKey: ["investigations", scope, "job", review.jobId],
    queryFn: ({ signal }) =>
      getReviewData<InvestigationJob>(`/api/jobs/${encodeURIComponent(review.jobId)}`, signal),
    enabled: opened,
  });
  const eligible = sample.data?.result?.evidence.filter((row) =>
    review.evidenceIds.includes(row.id),
  );
  return (
    <section className="grid min-w-0 gap-2">
      <h4 className="font-medium">效果复查 · {assessments[review.assessment]}</h4>
      <p className="wrap-break-word">{review.note}</p>
      <CardDescription>
        样本范围 · {when(review.windowFrom)} 至 {when(review.windowTo)}
      </CardDescription>
      <CardDescription>复查时间 · {when(review.reviewedAt)}</CardDescription>
      <Button asChild variant="outline" size="sm" className="justify-self-start">
        <a href={jobHref(review.jobId)}>
          查看后续调查（引用 {review.evidenceIds.length} 条）{" "}
          <ArrowUpRight data-icon="inline-end" />
        </a>
      </Button>
      <ReviewDetails title="核对本次复查引用的证据" onOpenChange={setOpened}>
        {sample.isPending && (
          <Skeleton className="h-10" role="status" aria-label="正在读取复查证据" />
        )}
        {sample.error && <ReviewError error={sample.error} retry={() => void sample.refetch()} />}
        {eligible && (
          <ul className="grid gap-2">
            {eligible.map((row) => (
              <li key={row.id} className="wrap-break-word">
                {compactTimes(row.summary)}
              </li>
            ))}
          </ul>
        )}
      </ReviewDetails>
    </section>
  );
}

function SampleForm({
  proposal,
  job,
  scope,
  recent,
  reviews,
  appliedAt,
  onSaved,
}: {
  proposal: Proposal;
  job: InvestigationJob;
  scope: string;
  recent: RecentJob[];
  reviews: Review[];
  appliedAt: string;
  onSaved: () => Promise<void>;
}) {
  const [choice, setChoice] = useState("");
  const [address, setAddress] = useState("");
  const [manualId, setManualId] = useState("");
  const [linkError, setLinkError] = useState<Error>();
  const addressId = useId();
  const id = choice === "link" ? manualId : choice;
  const reviewedJobs = new Set(reviews.map((review) => review.jobId));
  const sampleAfter = reviews.reduce(
    (latest, review) => Math.max(latest, Date.parse(review.windowTo)),
    Date.parse(appliedAt),
  );
  const candidates = recent.filter(
    (row) =>
      row.id !== job.id &&
      !reviewedJobs.has(row.id) &&
      row.status === "succeeded" &&
      row.source === job.request.source &&
      Date.parse(row.windowFrom) >= sampleAfter &&
      Date.parse(row.windowTo) <= Date.now() &&
      row.evidenceCount > 0,
  );
  const sample = useQuery({
    queryKey: ["investigations", scope, "job", id],
    queryFn: ({ signal }) =>
      getReviewData<InvestigationJob>(`/api/jobs/${encodeURIComponent(id)}`, signal),
    enabled: !!id,
  });
  const baseline = new Set([
    ...proposal.evidence.map((row) => row.id),
    ...reviews.flatMap((review) => review.evidenceIds),
  ]);
  const result = sample.data?.result;
  const independent = result?.evidence.filter(
    (row) =>
      !baseline.has(row.id) &&
      Date.parse(row.occurredAt) >= Date.parse(result.query.from) &&
      Date.parse(row.occurredAt) < Date.parse(result.query.to),
  );
  const valid =
    !!sample.data &&
    !!result &&
    id !== job.id &&
    !reviewedJobs.has(id) &&
    sample.data.status === "succeeded" &&
    result.source === job.request.source &&
    Date.parse(result.query.from) >= sampleAfter &&
    Date.parse(result.query.to) <= Date.now() &&
    !!independent?.length;

  function resolveLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLinkError(undefined);
    try {
      const url = new URL(address, location.origin);
      if (url.origin !== location.origin || url.pathname !== "/investigations")
        throw new Error("请填写当前应用的调查详情链接。");
      const job = url.searchParams.get("job");
      if (!job || !jobPattern.test(job)) throw new Error("调查链接缺少有效编号。");
      setManualId(job);
    } catch (cause) {
      setLinkError(cause instanceof Error ? cause : new Error("调查链接无效。"));
    }
  }

  return (
    <ReviewDetails title={reviews.length ? "使用新一批样本继续复查" : "选择后续调查并复查"}>
      <div className="grid min-w-0 gap-4">
        {!candidates.length && (
          <CardDescription>
            最近调查中还没有可用的新样本。可以用已完成调查的链接核对样本。
          </CardDescription>
        )}
        <ReviewSelect
          label="后续调查"
          value={choice}
          onChange={(next) => {
            setChoice(next);
            setManualId("");
            setLinkError(undefined);
          }}
          options={{
            ...Object.fromEntries(
              candidates.map((row) => [
                row.id,
                `${when(row.windowFrom)} 至 ${when(row.windowTo)} · ${row.question}`,
              ]),
            ),
            link: "使用其他调查的链接",
          }}
        />
        {choice === "link" && (
          <form className="grid gap-2" onSubmit={resolveLink}>
            <Label htmlFor={addressId}>调查链接</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={addressId}
                className="min-w-0 flex-1"
                value={address}
                required
                onChange={(event) => {
                  setAddress(event.target.value);
                  setManualId("");
                  setLinkError(undefined);
                }}
              />
              <Button variant="outline" type="submit">
                读取调查
              </Button>
            </div>
            {linkError && <ReviewError error={linkError} />}
          </form>
        )}
        {id && sample.isPending && (
          <Skeleton className="h-10" role="status" aria-label="正在核对后续调查" />
        )}
        {sample.error && <ReviewError error={sample.error} retry={() => void sample.refetch()} />}
        {sample.data && (!valid || !independent || !result) && (
          <ReviewError
            error={
              new Error("请选择同一来源的已完成调查。取样须在执行和前轮复查之后，并附有新的证据。")
            }
          />
        )}
        {valid && independent && result && (
          <OutcomeForm
            key={id}
            id={id}
            proposal={proposal}
            evidence={independent}
            insufficient={result.status === "insufficient_evidence"}
            onSaved={onSaved}
          />
        )}
      </div>
    </ReviewDetails>
  );
}

function OutcomeForm({
  id,
  proposal,
  evidence,
  insufficient,
  onSaved,
}: {
  id: string;
  proposal: Proposal;
  evidence: Observation[];
  insufficient: boolean;
  onSaved: () => Promise<void>;
}) {
  const noteId = useId();
  const [assessment, setAssessment] = useState(insufficient ? "inconclusive" : "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const evidenceIds = form.getAll("evidenceIds");
    setError(undefined);
    if (!evidenceIds.length || !assessment) {
      setError(new Error("请选择支持结论的证据和观察到的变化。"));
      return;
    }
    setPending(true);
    try {
      await postReviewData(proposalPath(proposal.id, "outcome"), {
        jobId: id,
        evidenceIds,
        assessment,
        note: form.get("note"),
      });
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("暂时无法保存复查结论。"));
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="grid min-w-0 gap-4" onSubmit={(event) => void submit(event)}>
      <fieldset disabled={pending} className="grid min-w-0 gap-4">
        <EvidenceChoices evidence={evidence} label="选择支持结论的后续证据" />
        <ReviewSelect
          label="观察到的变化"
          value={assessment}
          onChange={setAssessment}
          disabled={pending}
          options={insufficient ? { inconclusive: assessments.inconclusive } : assessments}
        />
        <div className="grid gap-2">
          <Label htmlFor={noteId}>这些证据如何支持结论</Label>
          <Textarea id={noteId} name="note" maxLength={2000} required />
        </div>
      </fieldset>
      {error && <ReviewError error={error} />}
      <Button type="submit" disabled={pending} className="justify-self-start">
        {pending ? "正在保存…" : "保存复查结论"}
      </Button>
    </form>
  );
}
