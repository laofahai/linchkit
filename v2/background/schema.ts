import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { InvestigationRequest, InvestigationResult } from "./investigation";

export const investigationJobs = pgTable(
  "v2_investigation_jobs",
  {
    id: uuid("id").primaryKey(),
    organization: text("organization").notNull(),
    key: text("key").notNull(),
    request: jsonb("request").$type<InvestigationRequest>().notNull(),
    result: jsonb("result").$type<InvestigationResult>(),
    traceContext: jsonb("trace_context").$type<Record<string, string>>(),
    status: text("status", { enum: ["queued", "running", "succeeded", "failed", "cancelled"] })
      .default("queued")
      .notNull(),
    attempts: integer("attempts").default(0).notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    availableAt: timestamp("available_at", { withTimezone: true }).defaultNow().notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    worker: text("worker"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("v2_investigation_organization_key").on(table.organization, table.key),
    index("v2_investigation_available").on(table.status, table.availableAt),
    index("v2_investigation_lease").on(table.status, table.leaseUntil),
  ],
);
