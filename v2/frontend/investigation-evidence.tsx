import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Separator,
} from "@linchkit/ui-kit/components";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { InvestigationResult, Observation } from "../background/investigation";
import { type CatalogOperation, entityOf, invokeAction, type Model } from "./api";
import { compactTimes, when } from "./investigation-api";
import { ReviewDetails } from "./investigation-controls";
import { primaryKey } from "./receipt";

function RecordTitle({
  reader,
  id,
  model,
  scope,
}: {
  reader: CatalogOperation;
  id: string;
  model: Model;
  scope: string;
}) {
  const label = useRef<HTMLHeadingElement>(null);
  const [visible, setVisible] = useState(false);
  const entity = entityOf(reader);
  const field = primaryKey(reader);
  useEffect(() => {
    const heading = label.current;
    if (!heading || visible || entity?.source !== "native" || field === "id") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setVisible(true);
    });
    observer.observe(heading);
    return () => observer.disconnect();
  }, [entity?.source, field, visible]);
  const title = useQuery({
    queryKey: [
      "investigations",
      scope,
      "record-title",
      model.generation ?? model.version,
      reader.name,
      id,
    ],
    queryFn: async () => {
      const result = await invokeAction(reader, { id }, model);
      const output = result.output;
      const value =
        output && typeof output === "object" && !Array.isArray(output)
          ? (output as Record<string, unknown>)[field]
          : undefined;
      return typeof value === "string" && value.trim() ? value : null;
    },
    enabled: visible,
  });
  return (
    <h3 className="font-medium wrap-break-word" ref={label}>
      {title.data ?? `${entity?.title ?? reader.title} · ${id.slice(0, 8)}`}
    </h3>
  );
}

function EvidenceRow({
  entry,
  model,
  scope,
}: {
  entry: Observation;
  model?: Model;
  scope: string;
}) {
  const ref = entry.recordRef;
  const reader = model?.operations.find(
    (op) => op.annotations?.readOnlyHint && op.name === ref?.reader,
  );
  const recordLink = reader && ref && model;
  const summary = compactTimes(entry.summary);
  return (
    <li className="grid min-w-0 gap-2">
      {reader && ref && model && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <RecordTitle reader={reader} id={ref.id} model={model} scope={scope} />
          <Button asChild variant="outline" size="sm">
            <a href={`/?${new URLSearchParams({ view: ref.reader, id: ref.id })}`}>
              查看原单 <ArrowUpRight data-icon="inline-end" />
            </a>
          </Button>
        </div>
      )}
      <time dateTime={entry.occurredAt} className="text-xs text-muted-foreground">
        {when(entry.occurredAt)}
      </time>
      {summary.length > 160 && recordLink ? (
        <>
          <p className="wrap-break-word">{summary.slice(0, 157)}…</p>
          <ReviewDetails title="展开完整取证记录">
            <p className="wrap-break-word">{summary}</p>
          </ReviewDetails>
        </>
      ) : (
        <p className="wrap-break-word">{summary}</p>
      )}
    </li>
  );
}

export function InvestigationEvidence({
  result,
  model,
  scope,
  atLimit,
}: {
  result: InvestigationResult;
  model?: Model;
  scope: string;
  atLimit: boolean;
}) {
  return (
    <Card id="evidence" className="min-w-0 scroll-mt-16">
      <CardHeader>
        <CardTitle>
          <h2>调查证据</h2>
        </CardTitle>
        <CardDescription>
          核查 {result.reviewedObservations} 条 · 引用 {result.evidence.length} 条
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {atLimit && <CardDescription>本次抽取已达上限，时间窗内可能还有其他记录。</CardDescription>}
        {result.evidence.length ? (
          <ol className="grid gap-4">
            {result.evidence.map((entry, index) => (
              <Fragment key={entry.id}>
                {index > 0 && (
                  <li aria-hidden="true">
                    <Separator />
                  </li>
                )}
                <EvidenceRow entry={entry} model={model} scope={scope} />
              </Fragment>
            ))}
          </ol>
        ) : (
          <CardDescription>
            {result.status === "insufficient_evidence"
              ? "本次取样提供的证据不足。请核对来源和时间段。"
              : "本次调查没有引用原始证据。"}
          </CardDescription>
        )}
      </CardContent>
    </Card>
  );
}
