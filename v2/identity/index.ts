import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Actor } from "../core";
import { identityCredentials, identityPrincipals } from "./schema";

type HumanRole = (typeof identityPrincipals.$inferSelect)["role"];
type Kind = (typeof identityCredentials.$inferSelect)["kind"];

export interface IdentityActor extends Actor {
  id: string;
  principalId: string;
  credentialId: string;
  organization: string;
  kind: Kind;
  role: HumanRole | "agent";
}

export interface IdentityCredential {
  id: string;
  token: string;
  expiresAt: Date;
}

export interface IdentityAuthenticator {
  authenticate(request: Request): Promise<IdentityActor | null>;
}

interface SignInInput {
  organization?: unknown;
  username?: unknown;
  password?: unknown;
}

export interface BootstrapInput extends SignInInput {
  grants?: unknown;
  role?: unknown;
}

export class IdentityError extends Error {
  constructor(
    readonly code: "invalid_input" | "permission_denied",
    message: string,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

interface CookieOptions {
  secure?: boolean;
  origin?: URL;
}

// Browsers send a host's cookies to every port. Select the cookie for this
// deployment using its configured public origin, including behind a proxy.
function cookieName(origin?: URL) {
  if (!origin || (origin.protocol === "https:" && !origin.port)) return "linchkit_session";
  return `linchkit_session_${origin.port || "80"}`;
}
const sessionTtlSeconds = 8 * 60 * 60;
const maximumDelegationTtlSeconds = 60 * 60;
const slugPattern = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const grantPattern = /^[a-z][a-z0-9_.:-]{0,127}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bearerPattern = /^Bearer (lka_[a-zA-Z0-9_-]{43})$/i;
const sessionPattern = /^lks_[a-zA-Z0-9_-]{43}$/;

function isSlug(value: unknown): value is string {
  return typeof value === "string" && slugPattern.test(value);
}

function isPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 12 && Buffer.byteLength(value) <= 256;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

function validateGrants(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((grant) => typeof grant !== "string" || !grantPattern.test(grant))
  ) {
    throw new IdentityError("invalid_input", "Expected valid action names.");
  }
  return [...new Set<string>(value)];
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function readSessionToken(request: Request, nameForOrigin: string) {
  let sessionToken: string | null = null;
  for (const cookie of request.headers.get("cookie")?.split(";") ?? []) {
    const [name, token, extra] = cookie.trim().split("=");
    if (name !== nameForOrigin) continue;
    if (sessionToken || extra !== undefined || !token || !sessionPattern.test(token)) return null;
    sessionToken = token;
  }
  return sessionToken;
}

function writeCookie(
  value: string,
  maxAgeSeconds: number,
  { origin, secure = origin?.protocol !== "http:" }: CookieOptions = {},
) {
  return `${cookieName(origin)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function sessionCookie(credential: IdentityCredential, options?: CookieOptions) {
  if (!sessionPattern.test(credential.token)) {
    throw new IdentityError("invalid_input", "Expected a session credential.");
  }
  const maxAge = Math.max(0, Math.ceil((credential.expiresAt.getTime() - Date.now()) / 1000));
  return writeCookie(credential.token, maxAge, options);
}

export function clearSessionCookie(options?: CookieOptions) {
  return writeCookie("", 0, options);
}

/**
 * Opaque session and delegated credentials use server-side expiry and revocation.
 * Every authentication reads current principal grants from the database.
 */
export function createIdentityStore(db: PostgresJsDatabase, origin?: URL) {
  const nameForOrigin = cookieName(origin);
  let fallbackHash: Promise<string> | undefined;

  async function lookupCredential(
    connection: Pick<PostgresJsDatabase, "select">,
    kind: Kind,
    match: SQL,
    lockCredential = false,
  ): Promise<IdentityActor | null> {
    const query = connection
      .select({
        credentialId: identityCredentials.id,
        delegatedGrants: identityCredentials.grants,
        principalId: identityPrincipals.id,
        organization: identityPrincipals.organization,
        principalGrants: identityPrincipals.grants,
        role: identityPrincipals.role,
      })
      .from(identityCredentials)
      .innerJoin(identityPrincipals, eq(identityCredentials.principalId, identityPrincipals.id))
      .where(
        and(
          match,
          eq(identityCredentials.kind, kind),
          isNull(identityCredentials.revokedAt),
          gt(identityCredentials.expiresAt, sql`now()`),
        ),
      )
      .limit(1);
    const [row] = await (lockCredential ? query.for("share", { of: identityCredentials }) : query);
    if (!row) return null;
    return {
      id: kind === "agent" ? row.credentialId : row.principalId,
      principalId: row.principalId,
      credentialId: row.credentialId,
      organization: row.organization,
      scope: row.organization,
      kind,
      role: kind === "agent" ? "agent" : row.role,
      grants:
        kind === "agent"
          ? row.delegatedGrants.filter((grant) => row.principalGrants.includes(grant))
          : row.principalGrants,
    };
  }

  async function requireSession(
    connection: Pick<PostgresJsDatabase, "select">,
    actor: IdentityActor,
  ) {
    if (actor.kind !== "session" || !isUuid(actor.credentialId)) {
      throw new IdentityError("permission_denied", "A human session is required.");
    }
    const active = await lookupCredential(
      connection,
      "session",
      eq(identityCredentials.id, actor.credentialId),
      true,
    );
    if (!active || active.principalId !== actor.principalId || active.scope !== actor.scope) {
      throw new IdentityError("permission_denied", "The human session is no longer active.");
    }
    return active;
  }

  async function issueCredential(
    connection: Pick<PostgresJsDatabase, "insert">,
    input: { kind: Kind; principalId: string; grants: string[]; ttlSeconds: number },
  ): Promise<IdentityCredential> {
    const tokenPrefix = input.kind === "session" ? "lks_" : "lka_";
    const token = `${tokenPrefix}${randomBytes(32).toString("base64url")}`;
    const [credential] = await connection
      .insert(identityCredentials)
      .values({
        kind: input.kind,
        principalId: input.principalId,
        tokenHash: hashToken(token),
        grants: input.grants,
        expiresAt: sql`now() + (${input.ttlSeconds} * interval '1 second')`,
      })
      .returning({ id: identityCredentials.id, expiresAt: identityCredentials.expiresAt });
    if (!credential) throw new Error("Credential creation returned no row.");
    return { ...credential, token };
  }

  return {
    async authenticate(request: Request): Promise<IdentityActor | null> {
      const authorization = request.headers.get("authorization");
      const token =
        authorization === null
          ? readSessionToken(request, nameForOrigin)
          : bearerPattern.exec(authorization)?.[1];
      if (!token) return null;
      return lookupCredential(
        db,
        authorization === null ? "session" : "agent",
        eq(identityCredentials.tokenHash, hashToken(token)),
      );
    },

    async signIn({ organization, username, password }: SignInInput) {
      if (!isSlug(organization) || !isSlug(username) || !isPassword(password)) return null;
      const [principal] = await db
        .select({ id: identityPrincipals.id, passwordHash: identityPrincipals.passwordHash })
        .from(identityPrincipals)
        .where(
          and(
            eq(identityPrincipals.organization, organization),
            eq(identityPrincipals.username, username),
          ),
        )
        .limit(1);
      let hash = principal?.passwordHash;
      if (!hash) {
        fallbackHash ??= Bun.password.hash(randomBytes(32).toString("hex"));
        hash = await fallbackHash;
      }
      const valid = await Bun.password.verify(password, hash);
      if (!valid || !principal) return null;
      return issueCredential(db, {
        principalId: principal.id,
        kind: "session",
        grants: [],
        ttlSeconds: sessionTtlSeconds,
      });
    },

    async signOut(request: Request) {
      const token = readSessionToken(request, nameForOrigin);
      if (!token) return;
      await db
        .update(identityCredentials)
        .set({ revokedAt: sql`now()`, revokedBy: identityCredentials.principalId })
        .where(
          and(
            eq(identityCredentials.tokenHash, hashToken(token)),
            eq(identityCredentials.kind, "session"),
            isNull(identityCredentials.revokedAt),
          ),
        );
    },

    async createDelegation(
      actor: IdentityActor,
      input: { grants?: unknown; ttlSeconds?: unknown },
    ) {
      const grants = validateGrants(input.grants);
      const ttlSeconds = input.ttlSeconds;
      if (
        !grants.length ||
        typeof ttlSeconds !== "number" ||
        !Number.isInteger(ttlSeconds) ||
        ttlSeconds < 1 ||
        ttlSeconds > maximumDelegationTtlSeconds
      ) {
        throw new IdentityError(
          "invalid_input",
          "Set action grants and a lifetime of 1–3600 seconds.",
        );
      }
      return db.transaction(async (tx) => {
        const active = await requireSession(tx, actor);
        if (grants.some((grant) => !active.grants.includes(grant))) {
          throw new IdentityError("permission_denied", "Delegation exceeds current action grants.");
        }
        return issueCredential(tx, {
          principalId: active.principalId,
          kind: "agent",
          grants,
          ttlSeconds,
        });
      });
    },

    async listDelegations(actor: IdentityActor, cursor?: string) {
      return db.transaction(async (tx) => {
        const active = await requireSession(tx, actor);
        const owner = and(
          eq(identityCredentials.principalId, active.principalId),
          eq(identityCredentials.kind, "agent"),
        );
        let older: SQL | undefined;
        if (cursor !== undefined) {
          if (!isUuid(cursor))
            throw new IdentityError("invalid_input", "Invalid delegation cursor.");
          // Keep PostgreSQL's full timestamp precision for keyset pagination.
          const [anchor] = await tx
            .select({ createdAt: sql<string>`${identityCredentials.createdAt}::text` })
            .from(identityCredentials)
            .where(and(owner, eq(identityCredentials.id, cursor)))
            .limit(1);
          if (!anchor) throw new IdentityError("invalid_input", "Invalid delegation cursor.");
          older = sql`(${identityCredentials.createdAt}, ${identityCredentials.id}) < (${anchor.createdAt}::timestamptz, ${cursor}::uuid)`;
        }
        const pageSize = 25;
        const rows = await tx
          .select({
            id: identityCredentials.id,
            grants: identityCredentials.grants,
            createdAt: identityCredentials.createdAt,
            expiresAt: identityCredentials.expiresAt,
            revokedAt: identityCredentials.revokedAt,
          })
          .from(identityCredentials)
          .where(and(owner, older))
          .orderBy(desc(identityCredentials.createdAt), desc(identityCredentials.id))
          .limit(pageSize + 1);
        const delegations = rows.slice(0, pageSize);
        return {
          delegations,
          ...(rows.length > pageSize && { nextCursor: delegations[pageSize - 1]?.id }),
        };
      });
    },

    async revokeDelegation(actor: IdentityActor, id: unknown): Promise<boolean> {
      if (!isUuid(id)) throw new IdentityError("invalid_input", "Expected a delegation ID.");
      return db.transaction(async (tx) => {
        const active = await requireSession(tx, actor);
        const organizationOwners = tx
          .select({ id: identityPrincipals.id })
          .from(identityPrincipals)
          .where(eq(identityPrincipals.organization, active.organization));
        const allowedOwner =
          active.role === "admin"
            ? inArray(identityCredentials.principalId, organizationOwners)
            : eq(identityCredentials.principalId, active.principalId);
        const revoked = await tx
          .update(identityCredentials)
          .set({ revokedAt: sql`now()`, revokedBy: active.principalId })
          .where(
            and(
              eq(identityCredentials.id, id),
              eq(identityCredentials.kind, "agent"),
              isNull(identityCredentials.revokedAt),
              allowedOwner,
            ),
          )
          .returning({ id: identityCredentials.id });
        return revoked.length > 0;
      });
    },

    async setPrincipalGrants(
      actor: IdentityActor,
      input: { principalId?: unknown; grants?: unknown },
    ): Promise<boolean> {
      const grants = validateGrants(input.grants);
      const { principalId } = input;
      if (!isUuid(principalId))
        throw new IdentityError("invalid_input", "Expected a principal ID.");
      return db.transaction(async (tx) => {
        const active = await requireSession(tx, actor);
        if (active.role !== "admin" || grants.some((grant) => !active.grants.includes(grant))) {
          throw new IdentityError("permission_denied", "Grant assignment exceeds your authority.");
        }
        const updated = await tx
          .update(identityPrincipals)
          .set({ grants })
          .where(
            and(
              eq(identityPrincipals.id, principalId),
              eq(identityPrincipals.organization, active.organization),
            ),
          )
          .returning({ id: identityPrincipals.id });
        return updated.length > 0;
      });
    },

    async bootstrap({ organization, username, password, grants, role = "admin" }: BootstrapInput) {
      if (
        !isSlug(organization) ||
        !isSlug(username) ||
        !isPassword(password) ||
        (role !== "admin" && role !== "member")
      ) {
        throw new IdentityError(
          "invalid_input",
          "Expected organization, username, role and a password of at least 12 characters.",
        );
      }
      const actionGrants = validateGrants(grants);
      const passwordHash = await Bun.password.hash(password);
      const inserted = await db
        .insert(identityPrincipals)
        .values({ organization, username, passwordHash, role, grants: actionGrants })
        .onConflictDoNothing({
          target: [identityPrincipals.organization, identityPrincipals.username],
        })
        .returning({ id: identityPrincipals.id });
      return inserted.length > 0;
    },
  };
}

export type IdentityStore = ReturnType<typeof createIdentityStore>;
