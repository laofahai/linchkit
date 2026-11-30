import type { Actor, Report } from "../core";
import type { CompiledFlow } from "./definition";
import { currentReceipt, hasEffectGrants, isHostDispatch, isPending } from "./results";
import type { FlowRun as Run } from "./store";
import type { FlowState } from "./types";

export type Effect = NonNullable<CompiledFlow["steps"][number]["compensate"]>;

export const recoveredFlowSignature = (signature: string) => `host-recovery-v1:${signature}`;
export const atomicFlowSignature = (signature: string, linked = false) =>
  `${linked ? "native-relations-v1" : "native-atomic-v1"}:${signature}`;

export function sameFlowContract(run: Run, flow: CompiledFlow) {
  return (
    run.signature === flow.signature ||
    run.signature === recoveredFlowSignature(flow.signature) ||
    run.signature === atomicFlowSignature(flow.signature) ||
    run.signature === atomicFlowSignature(flow.signature, true)
  );
}

export function currentEffect(state: FlowState, flow: CompiledFlow): Effect | undefined {
  const step = flow.steps[state.index];
  if (state.phase === "forward") return step;
  return state.phase === "compensating" ? step?.compensate : undefined;
}

export function canAttemptTakeover(actor: Actor, run: Run, flow: CompiledFlow) {
  const effect = currentEffect(run.state, flow);
  const receipt = currentReceipt(run.state);
  return (
    run.invokedBy !== actor.id &&
    sameFlowContract(run, flow) &&
    (!isPending(receipt) || isHostDispatch(receipt)) &&
    effect !== undefined &&
    actor.grants.includes(`advance_flow_${flow.name}`) &&
    hasEffectGrants(flow, effect, new Set(actor.grants))
  );
}

const phaseLabels = {
  ready: "待执行下一步",
  compensating: "待执行补偿",
  completed: "流程已完成",
  compensated: "已完成补偿",
  rejected: "流程已拒绝",
  needs_attention: "需要人工处理",
  awaiting_verification: "等待核实执行结果",
  model_changed: "原流程版本已变更",
};

export function describe(
  run: Run,
  flow: CompiledFlow,
  access = { ownedByCaller: true, canTakeover: false },
): Report {
  const { state } = run;
  const effect = currentEffect(state, flow);
  const modelChanged = !sameFlowContract(run, flow);
  const receipt = currentReceipt(state);
  const pending = isPending(receipt);
  const status =
    effect && modelChanged
      ? "model_changed"
      : pending
        ? "awaiting_verification"
        : state.phase === "forward"
          ? "ready"
          : state.phase;
  return {
    record: run.key,
    summary: phaseLabels[status],
    findings: [],
    output: {
      status,
      direction: state.phase,
      revision: run.revision,
      ...access,
      takenOver: !!state.takeover,
      modelChanged,
      canVerify:
        status !== "model_changed" &&
        !!(pending && (receipt.hostRequestKey || (receipt.status === "unknown" && effect?.verify))),
      index: state.index,
      receipts: state.receipts.map(
        ({
          outputs: _outputs,
          hostConfirmed: _confirmed,
          nativeCommitted: _nativeCommitted,
          hostAttemptNumber: _attempt,
          ...receipt
        }) => receipt,
      ),
      ...(effect && status !== "model_changed" && { nextAction: effect.action }),
    },
  };
}
