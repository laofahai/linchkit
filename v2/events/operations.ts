import type postgres from "postgres";
import type { nativeEventDeliveries } from "../storage/schema";
import type { NativeRecordEvent } from "./types";

export const MAX_DELIVERY_PAGE_SIZE = 200;

type DeliveryScope = Pick<NativeRecordEvent, "scope" | "namespace">;
type DeliveryReference = NativeRecordEvent & {
  subscriberId: string;
  subscriberVersion: string;
  attempts: number;
  maxAttempts: number;
};
type DeliveryError = (typeof nativeEventDeliveries.$inferSelect)["error"];
type FailedDelivery = DeliveryReference & {
  status: "failed";
  error: DeliveryError;
  failedAt: Date;
};
type RequeuedDelivery = DeliveryReference & {
  status: "pending";
  previousError: DeliveryError;
  requeuedAt: Date;
};

function failedInScope(sql: postgres.Sql, { scope, namespace }: DeliveryScope) {
  if (!scope.trim() || !namespace.trim()) throw new Error("Event delivery scope is required");
  return sql`
    FROM linchkit_native_event_deliveries d
    JOIN linchkit_native_record_events e ON e.id = d.event_id
    WHERE e.scope = ${scope} AND e.namespace = ${namespace} AND d.status = 'failed'
  `;
}

function deliveryReference(sql: postgres.Sql) {
  return sql`d.id AS "deliveryId", e.id AS "eventId", e.scope, e.namespace, e.entity,
    e.record_id AS "recordId", e.kind, d.subscriber_id AS "subscriberId",
    d.subscriber_version AS "subscriberVersion", d.attempts`;
}

export async function listFailedDeliveries(
  sql: postgres.Sql,
  page: DeliveryScope & { limit: number; after?: string },
) {
  const { limit, after } = page;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELIVERY_PAGE_SIZE) {
    throw new Error("Invalid event delivery page size");
  }
  const rows = await sql<FailedDelivery[]>`
    SELECT ${deliveryReference(sql)}, d.max_attempts AS "maxAttempts", d.status, d.error,
      d.updated_at AS "failedAt"
    ${failedInScope(sql, page)}
    ${after ? sql`AND d.id > ${after}` : sql``}
    ORDER BY d.id
    LIMIT ${limit + 1}
  `;
  const deliveries = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? (deliveries.at(-1)?.deliveryId ?? null) : null;
  return { deliveries, nextCursor };
}

export async function replayFailedDelivery(
  sql: postgres.Sql,
  target: DeliveryScope & { deliveryId: string; attempts: number },
) {
  const [requeued] = await sql<RequeuedDelivery[]>`
    WITH failed AS MATERIALIZED (
      SELECT ${deliveryReference(sql)}, d.error
      ${failedInScope(sql, target)}
        AND d.id = ${target.deliveryId} AND d.attempts = ${target.attempts}
        AND d.attempts < 2147483647
      FOR UPDATE OF d
    )
    UPDATE linchkit_native_event_deliveries d
    SET status = 'pending', max_attempts = d.attempts + 1, error = NULL,
      lease_until = NULL, lease_token = NULL, available_at = clock_timestamp(),
      updated_at = clock_timestamp()
    FROM failed f
    WHERE d.id = f."deliveryId"
    RETURNING f."deliveryId", f."eventId", f.scope, f.namespace, f.entity, f."recordId",
      f.kind, f."subscriberId", f."subscriberVersion", f.attempts,
      d.max_attempts AS "maxAttempts", d.status, f.error AS "previousError",
      d.updated_at AS "requeuedAt"
  `;
  return requeued ?? null;
}
