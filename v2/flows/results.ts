import type { ActionValue, Report } from "../core";
import { type CompiledFlow, resolveInput } from "./definition";
import type { FlowReceipt, FlowState } from "./types";

export function currentReceipt(state: FlowState) {
  return state.receipts.find(
    (receipt) => receipt.index === state.index && receipt.direction === state.phase,
  );
}

export function isPending(
  receipt: FlowReceipt | undefined,
): receipt is FlowReceipt & { status: "dispatching" | "unknown" } {
  return receipt?.status === "dispatching" || receipt?.status === "unknown";
}

export function isHostDispatch(
  receipt: FlowReceipt | undefined,
): receipt is FlowReceipt & { status: "dispatching"; hostRequestKey: string } {
  return receipt?.status === "dispatching" && !!receipt.hostRequestKey;
}

export function matches(report: Report, field: string, expected: ActionValue) {
  const { output } = report;
  return (
    output !== null &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    Object.hasOwn(output, field) &&
    output[field] === expected
  );
}

export function hasOutputGrants(
  flow: CompiledFlow,
  command: Parameters<typeof resolveInput>[0],
  grants: ReadonlySet<string>,
) {
  return Object.values(command.input).every((binding) => {
    if (typeof binding !== "object" || !("fromStep" in binding)) return true;
    const source = flow.steps.find((step) => step.id === binding.fromStep);
    return source !== undefined && grants.has(source.action);
  });
}

export function hasEffectGrants(
  flow: CompiledFlow,
  effect: NonNullable<CompiledFlow["steps"][number]["compensate"]>,
  grants: ReadonlySet<string>,
) {
  return [effect, effect.verify].every(
    (command) => !command || (grants.has(command.action) && hasOutputGrants(flow, command, grants)),
  );
}

export function bindStepInput(
  flow: CompiledFlow,
  state: FlowState,
  command: Parameters<typeof resolveInput>[0],
) {
  return resolveInput(command, state.input, ({ fromStep, field }) => {
    const index = flow.steps.findIndex((step) => step.id === fromStep);
    const receipt = state.receipts.find(
      (item) => item.index === index && item.direction === "forward" && item.status === "applied",
    );
    return receipt?.outputs && Object.hasOwn(receipt.outputs, field)
      ? receipt.outputs[field]
      : undefined;
  });
}

export function captureStepOutput(
  flow: CompiledFlow,
  receipt: FlowReceipt,
  report: Report | undefined,
) {
  const fields = receipt.direction === "forward" ? flow.captures.get(receipt.index) : undefined;
  if (!fields) return receipt;
  const output = report?.output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return receipt;
  const captured: [string, ActionValue][] = [];
  for (const field of fields) {
    const value = Object.hasOwn(output, field) ? output[field] : undefined;
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    )
      return receipt;
    captured.push([field, value]);
  }
  return { ...receipt, outputs: Object.fromEntries(captured) };
}

export function captureHostReceipt(flow: CompiledFlow, receipt: FlowReceipt, report?: Report) {
  return report ? captureStepOutput(flow, { ...receipt, hostConfirmed: true }, report) : receipt;
}
