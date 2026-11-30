import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export const releaseReceipts = pgTable(
  "lk_release_receipts",
  {
    scope: text().notNull(),
    revision: text().notNull(),
    actor: text().notNull(),
    buildRun: text().notNull(),
    buildUrl: text().notNull(),
    version: text().notNull(),
    observedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.revision] })],
);
