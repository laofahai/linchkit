import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { clearSessionCookie, createIdentityStore, sessionCookie } from ".";
import { identityCredentials, identityPrincipals } from "./schema";

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
  "authenticates sessions and enforces scoped, revocable Agent grants",
  async () => {
    if (!databaseUrl) throw new Error("Identity integration requires a migrated test database.");
    const database = createDatabase(databaseUrl);
    const identity = createIdentityStore(database.orm);
    const organization = `test-${randomUUID()}`;
    const foreignOrganization = `test-${randomUUID()}`;
    const password = "test-login-fixture-password";
    const adminSpec = {
      organization,
      username: "operator",
      password,
      grants: ["read_action", "write_action"],
    };
    const foreignSpec = { ...adminSpec, organization: foreignOrganization };
    const memberSpec = {
      ...adminSpec,
      username: "member",
      role: "member",
      grants: ["read_action"],
    };
    const bearer = (token: string) =>
      new Request("https://app.example.test/", { headers: { authorization: `Bearer ${token}` } });
    const openSession = async (spec: typeof adminSpec) => {
      const credential = await identity.signIn(spec);
      if (!credential) throw new Error("Expected a browser session.");
      const cookie = sessionCookie(credential);
      expect(cookie).toContain("HttpOnly; SameSite=Strict");
      expect(cookie).toEndWith("; Secure");
      expect(sessionCookie(credential, { secure: false })).not.toContain("Secure");
      const request = new Request("https://app.example.test/", {
        headers: { cookie: cookie.split(";")[0] ?? "" },
      });
      const actor = await identity.authenticate(request);
      if (!actor) throw new Error("Expected an authenticated browser user.");
      return { actor, request, credential };
    };
    try {
      await migrateDatabase(database);
      expect(await identity.bootstrap(adminSpec)).toBe(true);
      expect(await identity.bootstrap({ ...adminSpec, grants: [] })).toBe(false);
      await identity.bootstrap(memberSpec);
      await identity.bootstrap(foreignSpec);
      expect(
        await identity.signIn({ ...adminSpec, password: "invalid-login-password" }),
      ).toBeNull();
      expect(await identity.signIn({ ...adminSpec, username: "unknown" })).toBeNull();

      const admin = await openSession(adminSpec);
      const foreign = await openSession(foreignSpec);
      const member = await openSession(memberSpec);
      expect(admin.actor).toMatchObject({
        role: "admin",
        grants: adminSpec.grants,
        scope: organization,
      });
      expect(foreign.actor.scope).toBe(foreignOrganization);
      expect(member.actor).toMatchObject({ role: "member", grants: memberSpec.grants });
      expect(await identity.authenticate(bearer(member.credential.token))).toBeNull();

      await expect(
        identity.createDelegation(member.actor, { grants: ["write_action"], ttlSeconds: 300 }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      const agent = await identity.createDelegation(member.actor, {
        grants: ["read_action", "read_action"],
        ttlSeconds: 300,
      });
      const agentRequest = bearer(agent.token);
      const delegated = await identity.authenticate(agentRequest);
      if (!delegated) throw new Error("Expected an authenticated Agent.");
      expect(delegated).toMatchObject({
        id: agent.id,
        kind: "agent",
        role: "agent",
        principalId: member.actor.id,
        scope: organization,
        grants: ["read_action"],
      });
      await expect(identity.listDelegations(delegated)).rejects.toMatchObject({
        code: "permission_denied",
      });
      expect(await identity.listDelegations(admin.actor)).toEqual({ delegations: [] });
      expect(await identity.listDelegations(foreign.actor)).toEqual({ delegations: [] });
      for (const cursor of [agent.id, member.credential.id, "bad-cursor"]) {
        await expect(identity.listDelegations(admin.actor, cursor)).rejects.toMatchObject({
          code: "invalid_input",
        });
      }
      await expect(
        identity.createDelegation(delegated, { grants: ["read_action"], ttlSeconds: 300 }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      await expect(identity.revokeDelegation(delegated, agent.id)).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(
        identity.setPrincipalGrants(delegated, { principalId: member.actor.id, grants: [] }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      expect(await identity.revokeDelegation(foreign.actor, agent.id)).toBe(false);
      expect(
        await identity.setPrincipalGrants(foreign.actor, {
          principalId: member.actor.id,
          grants: ["write_action"],
        }),
      ).toBe(false);
      expect(
        await identity.setPrincipalGrants(admin.actor, {
          principalId: member.actor.id,
          grants: ["read_action", "write_action"],
        }),
      ).toBe(true);
      expect((await identity.authenticate(member.request))?.grants).toEqual([
        "read_action",
        "write_action",
      ]);
      expect((await identity.authenticate(agentRequest))?.grants).toEqual(["read_action"]);

      expect(
        await identity.setPrincipalGrants(admin.actor, {
          principalId: member.actor.id,
          grants: ["write_action"],
        }),
      ).toBe(true);
      expect((await identity.authenticate(agentRequest))?.grants).toEqual([]);
      expect(await identity.revokeDelegation(admin.actor, agent.id)).toBe(true);
      expect(await identity.revokeDelegation(admin.actor, agent.id)).toBe(false);
      expect(await identity.authenticate(agentRequest)).toBeNull();

      const expired = await identity.createDelegation(member.actor, {
        grants: ["write_action"],
        ttlSeconds: 1,
      });
      await Bun.sleep(1150);
      expect(await identity.authenticate(bearer(expired.token))).toBeNull();
      const inventory = await identity.listDelegations(member.actor);
      expect(inventory.delegations.map((d) => d.id)).toEqual([expired.id, agent.id]);
      expect(inventory.delegations[0]?.revokedAt).toBeNull();
      expect(inventory.delegations[0]?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(inventory.delegations[1]?.revokedAt).toBeInstanceOf(Date);
      expect(inventory.delegations[1]?.grants).toEqual(["read_action"]);
      expect(Object.keys(inventory.delegations[1] ?? {}).sort()).toEqual([
        "createdAt",
        "expiresAt",
        "grants",
        "id",
        "revokedAt",
      ]);
      const additional = await Promise.all(
        Array.from({ length: 24 }, () =>
          identity.createDelegation(member.actor, { grants: ["write_action"], ttlSeconds: 300 }),
        ),
      );
      const firstPage = await identity.listDelegations(member.actor);
      expect(firstPage.delegations).toHaveLength(25);
      expect(firstPage.nextCursor).toBe(firstPage.delegations.at(-1)?.id);
      const secondPage = await identity.listDelegations(member.actor, firstPage.nextCursor);
      expect(secondPage.nextCursor).toBeUndefined();
      expect(secondPage.delegations).toHaveLength(1);
      expect(
        new Set([...firstPage.delegations, ...secondPage.delegations].map((d) => d.id)),
      ).toEqual(new Set([expired.id, agent.id, ...additional.map((d) => d.id)]));
      await identity.signOut(member.request);
      await expect(identity.listDelegations(member.actor)).rejects.toMatchObject({
        code: "permission_denied",
      });
      expect(await identity.authenticate(member.request)).toBeNull();
      await expect(
        identity.createDelegation(member.actor, { grants: ["write_action"], ttlSeconds: 300 }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      expect(clearSessionCookie()).toContain("Max-Age=0");
    } finally {
      try {
        const organizations = inArray(identityPrincipals.organization, [
          organization,
          foreignOrganization,
        ]);
        const principalIds = database.orm
          .select({ id: identityPrincipals.id })
          .from(identityPrincipals)
          .where(organizations);
        await database.orm
          .delete(identityCredentials)
          .where(inArray(identityCredentials.principalId, principalIds));
        await database.orm.delete(identityPrincipals).where(organizations);
      } finally {
        await database.close();
      }
    }
  },
  12000,
);
