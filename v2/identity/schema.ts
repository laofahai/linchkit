import { index, pgEnum, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const identityRole = pgEnum("identity_role", ["admin", "member"]);
export const identityCredentialKind = pgEnum("identity_credential_kind", ["session", "agent"]);

export const identityPrincipals = pgTable(
  "identity_principals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organization: text("organization").notNull(),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: identityRole("role").notNull(),
    grants: text("grants").array().notNull(),
  },
  (table) => [
    unique("identity_principals_organization_username").on(table.organization, table.username),
  ],
);

export const identityCredentials = pgTable(
  "identity_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => identityPrincipals.id),
    kind: identityCredentialKind("kind").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    grants: text("grants").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => identityPrincipals.id),
  },
  (table) => [index("identity_credentials_principal_id").on(table.principalId)],
);
