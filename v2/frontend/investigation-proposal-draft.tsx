import { Button, Input, Label, Textarea } from "@linchkit/ui-kit/components";
import { type FormEvent, useId, useState } from "react";
import type { Observation } from "../background/investigation";
import {
  type Configuration,
  kinds,
  postReviewData,
  proposalsPath,
  targets,
} from "./investigation-api";
import { EvidenceChoices, ReviewError, ReviewSelect } from "./investigation-controls";

export function ProposalDraft({
  id,
  evidence,
  resources,
  onSaved,
}: {
  id: string;
  evidence: Observation[];
  resources: Configuration[];
  onSaved: () => Promise<void>;
}) {
  const [mode, setMode] = useState("manual");
  const [target, setTarget] = useState("organization");
  const [kind, setKind] = useState("configuration");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const field = useId();
  const resource = resources.find((entry) => `configuration-${entry.resource}` === mode);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const evidenceIds = data.getAll("evidenceIds").map(String);
    const expected = String(data.get("expected") ?? "").trim();
    setError(undefined);
    if (!evidenceIds.length) {
      setError(new Error("请选择至少一条调查证据。"));
      return;
    }
    if (!expected) {
      setError(new Error("请说明如何判断变更有效。"));
      return;
    }
    setPending(true);
    try {
      const change = {
        target,
        kind,
        resource: data.get("resource"),
        baseRevision: data.get("baseRevision"),
        diff: data.get("diff"),
        expected,
        evidenceIds,
      };
      if (resource) {
        const after = Number(data.get("amount"));
        if (!Number.isSafeInteger(after) || after < resource.minimum || after > resource.maximum)
          throw new Error("新值超出允许范围。");
        if (resource.value === after) throw new Error("新值与当前值相同。");
        await postReviewData(proposalsPath(id), {
          ...change,
          target: "organization",
          kind: "configuration",
          resource: resource.resource,
          baseRevision: resource.revision,
          diff: `${resource.title}: ${resource.value} → ${after}`,
          operation: { type: "set_integer", before: resource.value, after },
        });
      } else {
        await postReviewData(proposalsPath(id), change);
      }
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("暂时无法保存提案。"));
    } finally {
      setPending(false);
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="grid min-w-0 gap-4">
      <fieldset disabled={pending} className="grid min-w-0 gap-4">
        {!!resources.length && (
          <ReviewSelect
            label="执行方式"
            value={mode}
            onChange={setMode}
            disabled={pending}
            options={{
              manual: "由目标系统处理",
              ...Object.fromEntries(
                resources.map((item) => [
                  `configuration-${item.resource}`,
                  `调整配置 · ${item.title}`,
                ]),
              ),
            }}
          />
        )}
        {resource ? (
          <div key={resource.resource} className="grid gap-2">
            <Label htmlFor={`${field}-amount`}>
              {resource.title}（当前 {resource.value}）的新值
            </Label>
            <Input
              id={`${field}-amount`}
              name="amount"
              type="number"
              min={resource.minimum}
              max={resource.maximum}
              step={1}
              required
            />
          </div>
        ) : (
          <>
            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <ReviewSelect
                label="改变哪个系统"
                value={target}
                onChange={setTarget}
                options={targets}
                disabled={pending}
              />
              <ReviewSelect
                label="变更类型"
                value={kind}
                onChange={setKind}
                options={kinds}
                disabled={pending}
              />
              <div className="grid min-w-0 gap-2">
                <Label htmlFor={`${field}-resource`}>具体对象</Label>
                <Input id={`${field}-resource`} name="resource" maxLength={500} required />
              </div>
              <div className="grid min-w-0 gap-2">
                <Label htmlFor={`${field}-revision`}>当前版本或基线</Label>
                <Input id={`${field}-revision`} name="baseRevision" maxLength={500} required />
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor={`${field}-diff`}>准备怎样改</Label>
              <Textarea id={`${field}-diff`} name="diff" maxLength={16000} required />
            </div>
          </>
        )}
        <div className="grid gap-2">
          <Label htmlFor={`${field}-expected`}>如何判断有效</Label>
          <Textarea id={`${field}-expected`} name="expected" maxLength={2000} required />
        </div>
        <EvidenceChoices label="选择支持这项变更的证据" evidence={evidence} />
      </fieldset>
      {error && <ReviewError error={error} />}
      <Button type="submit" disabled={pending} className="justify-self-start">
        {pending ? "正在保存…" : "保存提案"}
      </Button>
    </form>
  );
}
