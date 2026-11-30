import { isHostRequestKey } from "../host-attempt-receipt";

export function hostAttemptSlot(actorScope: string, operation: string, record: number) {
  return `linchkit:host-attempt:${JSON.stringify([actorScope, operation, record])}`;
}

export function pendingHostAttempt(slot: string) {
  try {
    const key = sessionStorage.getItem(slot);
    return isHostRequestKey(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

export function reserveHostAttempt(slot: string, key: string) {
  const existing = pendingHostAttempt(slot);
  if (existing) return { key: existing, reserved: false };
  try {
    sessionStorage.setItem(slot, key);
  } catch {
    throw new Error("浏览器无法保存请求编号，当前无法安全发送这项宿主操作。");
  }
  return { key, reserved: true };
}

export function releaseHostAttempt(slot: string, key: string) {
  try {
    if (pendingHostAttempt(slot) === key) sessionStorage.removeItem(slot);
  } catch {
    // Leaving the reservation in place prevents accidental redispatch.
  }
}
