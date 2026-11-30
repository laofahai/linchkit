import { type ActionValue, type Actor, createRuntime, type IndustryPack } from "../core";
import { NativeWriterFenced } from "../model-precondition";
import { nativeMutationBinding } from "../native-mutations";
import type { CompiledFlow } from "./definition";
import { captureStepOutput } from "./results";
import type { FlowTransaction } from "./store";
import { finish } from "./transitions";
import type { FlowReceipt, FlowState } from "./types";

const definiteRejections = new Set([
  "invalid_input",
  "invalid_transition",
  "record_conflict",
  "record_stale",
  "record_unavailable",
]);

export function nativeFlowActions(pack: IndustryPack, flow: CompiledFlow) {
  const bindings = new Map(
    pack.operations.flatMap((operation) => {
      const bind = nativeMutationBinding(operation);
      return bind ? [[operation.name, bind] as const] : [];
    }),
  );
  const usedBindings = flow.steps.flatMap((step) => [
    bindings.get(step.action),
    step.compensate && bindings.get(step.compensate.action),
  ]);
  return {
    usesAtomic: usedBindings.some(Boolean),
    usesLinked: usedBindings.some((binding) => binding?.linked),
    async apply(name: string, actor: Actor, input: Record<string, ActionValue>) {
      const binding = bindings.get(name);
      if (!binding) return;
      const bind = await binding.prepare(actor, input);
      return async (tx: FlowTransaction) => {
        const action = bind(tx);
        return createRuntime({ ...pack, operations: [action] }, actor).invoke(name, input);
      };
    },
  };
}

export function nativeStepResult(options: {
  flow: CompiledFlow;
  state: FlowState;
  receipt: FlowReceipt;
  outcome: Awaited<ReturnType<ReturnType<typeof createRuntime>["invoke"]>>;
  requiresVerification: boolean;
}) {
  const { flow, state, receipt, outcome, requiresVerification } = options;
  if (!outcome.ok) {
    if (outcome.error === "model_changed") throw new NativeWriterFenced();
    if (outcome.error === "host_unavailable")
      return finish(state, flow, receipt, "not_dispatched", outcome.error);
    // Output validation can reject a report after the row was written. Roll back that write.
    if (!definiteRejections.has(outcome.error)) {
      throw new Error(`Native flow action ${receipt.action} failed: ${outcome.error}`);
    }
    return finish(state, flow, receipt, "rejected", outcome.error);
  }
  const captured = captureStepOutput(flow, receipt, outcome.report);
  return requiresVerification
    ? finish(state, flow, { ...captured, nativeCommitted: true }, "unknown", "verification_pending")
    : finish(state, flow, captured, "applied");
}
