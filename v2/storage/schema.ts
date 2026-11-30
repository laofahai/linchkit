import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { ActionValue, Operation } from "../core";
import type { FlowState } from "../flows/types";

type HostAttemptResult =
  | Awaited<ReturnType<Extract<Operation, { execute: unknown }>["execute"]>>
  | { hostError: "host_unavailable"; retryClosed: true };

export const reviewDecision = pgEnum("linchkit_review_decision", ["approved", "rejected"]);

export const decisions = pgTable(
  "linchkit_decisions",
  {
    scope: text("scope").notNull(),
    proposal: text("proposal").notNull(),
    actor: text("actor").notNull(),
    revision: text("revision").notNull(),
    decision: reviewDecision("decision").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.proposal] })],
);

export const nativeRecords = pgTable(
  "linchkit_native_records",
  {
    scope: text("scope").notNull(),
    model: text("model").notNull(),
    id: text("id").notNull(),
    stateEnteredAt: timestamp("state_entered_at", { withTimezone: true }),
    stateEpisode: uuid("state_episode"),
    creationValues: jsonb("creation_values").$type<Record<string, ActionValue>>(),
    values: jsonb("values").$type<Record<string, ActionValue>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.model, table.id] }),
    index("linchkit_native_state_age").on(table.scope, table.model, table.stateEnteredAt),
  ],
);

export const nativeRecordEvents = pgTable(
  "linchkit_native_record_events",
  {
    id: uuid("id").primaryKey(),
    scope: text("scope").notNull(),
    namespace: text("namespace").notNull(),
    entity: text("entity").notNull(),
    recordId: text("record_id").notNull(),
    kind: text("kind", { enum: ["created", "edited", "transitioned"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("linchkit_native_event_namespace_entity").on(table.namespace, table.entity)],
);

export const nativeEventDeliveries = pgTable(
  "linchkit_native_event_deliveries",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => nativeRecordEvents.id),
    subscriberId: text("subscriber_id").notNull(),
    subscriberVersion: text("subscriber_version").notNull(),
    status: text("status", { enum: ["pending", "running", "succeeded", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    error: text("error", { enum: ["handler_failed", "timeout", "lease_expired"] }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("linchkit_native_delivery_identity").on(
      table.eventId,
      table.subscriberId,
      table.subscriberVersion,
    ),
    index("linchkit_native_delivery_available").on(table.status, table.availableAt),
    index("linchkit_native_delivery_lease").on(table.status, table.leaseUntil),
  ],
);

export const hostActionAttempts = pgTable(
  "linchkit_host_action_attempts",
  {
    scope: text("scope").notNull(),
    namespace: text("namespace").notNull(),
    principal: text("principal").notNull(),
    operation: text("operation").notNull(),
    key: text("request_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    invokedBy: text("invoked_by").notNull(),
    result: jsonb("result").$type<Exclude<HostAttemptResult, null>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      columns: [table.scope, table.namespace, table.principal, table.operation, table.key],
    }),
  ],
);

export const flowRuns = pgTable(
  "linchkit_flow_runs",
  {
    scope: text("scope").notNull(),
    namespace: text("namespace").notNull(),
    flow: text("flow").notNull(),
    key: text("request_key").notNull(),
    principal: text("principal").notNull(),
    invokedBy: text("invoked_by").notNull(),
    signature: text("signature").notNull(),
    fingerprint: text("fingerprint").notNull(),
    state: jsonb("state").$type<FlowState>().notNull(),
    revision: integer("revision").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.namespace, table.flow, table.principal, table.key] }),
  ],
);
