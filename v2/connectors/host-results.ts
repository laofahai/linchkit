import { type ActionSchema, isActionReport, isHostActionError, type Report } from "../core";

export const uncertain = { hostError: "host_outcome_unverified" } as const;
export const undispatched = { hostError: "host_unavailable" } as const;
export const correlatedPrefix = "host-correlated-v1:";

export function claimsVerification({ output }: Report) {
  return output && typeof output === "object" && "verified" in output && output.verified === true;
}

export function checkedHostResult(result: unknown, outputSchema?: ActionSchema) {
  if (result && typeof result === "object" && "hostError" in result)
    return isHostActionError(result.hostError) ? { hostError: result.hostError } : uncertain;
  if (!isActionReport(result, outputSchema)) return uncertain;
  if (
    claimsVerification(result) &&
    !result.findings.some(({ state, evidence }) => state === "observed" && evidence.trim())
  )
    return uncertain;
  return result;
}

export function isRecordId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function checkedStoredResult(
  attempt: { result: unknown; fingerprint: string; finishedAt: Date | null },
  outputSchema?: ActionSchema,
) {
  const result = checkedHostResult(attempt.result, outputSchema);
  if (!attempt.fingerprint.startsWith(correlatedPrefix)) return result;
  const id = Number(
    /^[a-f0-9]{64}:([1-9][0-9]*)$/.exec(attempt.fingerprint.slice(correlatedPrefix.length))?.[1],
  );
  if (!isRecordId(id) || !attempt.finishedAt) return uncertain;
  if ("hostError" in result) {
    const raw = attempt.result;
    if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "hostError")) return uncertain;
    const fields = Object.keys(raw).length;
    const sealed =
      result.hostError === undispatched.hostError &&
      "retryClosed" in raw &&
      raw.retryClosed === true &&
      fields === 2;
    return fields === 1 || sealed ? result : uncertain;
  }
  const output = result.output;
  return output &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    output.verified === true &&
    output.id === id &&
    result.record === String(id)
    ? result
    : uncertain;
}
