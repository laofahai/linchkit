import type { CompiledFlow } from "./definition";
import type { FlowReceipt, FlowState } from "./types";

export function storeReceipt(state: FlowState, receipt: FlowReceipt): FlowState {
  return {
    ...state,
    receipts: [
      ...state.receipts.filter(
        (prior) => prior.direction !== receipt.direction || prior.index !== receipt.index,
      ),
      receipt,
    ],
  };
}

function previousEffect(state: FlowState, flow: CompiledFlow, index: number): FlowState {
  if (index < 0) return { ...state, phase: state.phase === "forward" ? "rejected" : "compensated" };
  const applied = state.receipts.find(
    (receipt) => receipt.index === index && receipt.direction === "forward",
  );
  return {
    ...state,
    index,
    // State-only reconciliation cannot prove ownership of an effect for undo.
    phase:
      flow.steps[index]?.compensate && applied?.status === "applied"
        ? "compensating"
        : "needs_attention",
  };
}

export function finish(
  state: FlowState,
  flow: CompiledFlow,
  receipt: FlowReceipt,
  status: "applied" | "reconciled" | "rejected" | "not_dispatched" | "unknown",
  error?: string,
) {
  const requiresOutput = receipt.direction === "forward" && flow.captures.has(receipt.index);
  const missingOutput =
    requiresOutput && !receipt.outputs && (status === "applied" || status === "reconciled");
  const { error: _priorError, ...attempt } = receipt;
  const recorded = storeReceipt(state, {
    ...attempt,
    status,
    finishedAt: new Date().toISOString(),
    ...(missingOutput ? { error: "output_evidence_missing" } : error ? { error } : {}),
  });
  if (missingOutput) return { ...recorded, phase: "needs_attention" as const };
  if (status === "unknown" || status === "not_dispatched") return recorded;
  if (status === "rejected") {
    return state.phase === "forward"
      ? previousEffect(recorded, flow, state.index - 1)
      : { ...recorded, phase: "needs_attention" as const };
  }
  if (state.phase === "compensating") return previousEffect(recorded, flow, state.index - 1);
  const index = state.index + 1;
  return {
    ...recorded,
    index,
    phase: index === flow.steps.length ? ("completed" as const) : ("forward" as const),
  };
}
