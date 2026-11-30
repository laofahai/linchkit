export interface HostActionReceipt {
  operation: string;
  requestKey: string;
  status: "pending" | "not_dispatched" | "unverified" | "verified" | "rejected";
  startedAt: string;
  finishedAt: string | null;
  error?: string;
  retryAllowed?: false;
}

export const isHostOperationName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value);
export const isHostRequestKey = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,90}$/.test(value);

export function hostReceiptPath(operation: string, key: string) {
  return `/api/host-attempts/${encodeURIComponent(operation)}/${encodeURIComponent(key)}`;
}
