import type { ActionValue } from "../core";

export type FlowPhase =
  | "forward"
  | "compensating"
  | "completed"
  | "compensated"
  | "rejected"
  | "needs_attention";

export type FlowReceipt = {
  direction: "forward" | "compensating";
  index: number;
  action: string;
  status: "dispatching" | "unknown" | "not_dispatched" | "applied" | "reconciled" | "rejected";
  startedAt: string;
  finishedAt?: string;
  hostRequestKey?: string;
  hostAttemptNumber?: number;
  hostConfirmed?: true;
  nativeCommitted?: true;
  error?: string;
  outputs?: Record<string, ActionValue>;
};

export const hostDispatchInterrupted = "dispatch_interrupted_before_host";

export interface FlowState {
  phase: FlowPhase;
  index: number;
  input: Record<string, ActionValue>;
  receipts: FlowReceipt[];
  takeover?: { fromDelegation: string; acceptedAt: string; previousHostRequestKey?: string };
}
