export type NativeRecordEventKind = "created" | "edited" | "transitioned";

export interface NativeRecordEvent {
  readonly eventId: string;
  /** Stable across retries. Use as the idempotency key for subscriber side effects. */
  readonly deliveryId: string;
  readonly scope: string;
  readonly namespace: string;
  readonly entity: string;
  readonly recordId: string;
  readonly kind: NativeRecordEventKind;
}

export interface NativeRecordSubscriber {
  readonly id: string;
  readonly entity: string;
  /** Change this when the handler contract changes. Pending deliveries retain their version. */
  readonly version: string;
  /** Delivery is at least once. The signal indicates timeout, shutdown, or lost ownership. */
  readonly handle: (event: NativeRecordEvent, signal: AbortSignal) => Promise<void>;
}

export type NativeEventBinding = {
  readonly namespace: string;
  readonly subscribers: readonly NativeRecordSubscriber[];
};
