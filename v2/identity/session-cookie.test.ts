import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { clearSessionCookie, createIdentityStore, sessionCookie } from "./index";

test("login and logout select the same deployment cookie on a shared browser host", () => {
  const credential = {
    id: "test",
    token: `lks_${"a".repeat(43)}`,
    expiresAt: new Date(Date.now() + 60_000),
  };
  for (const [url, name, secure] of [
    ["http://localhost:3191", "linchkit_session_3191", false],
    ["http://localhost:3192", "linchkit_session_3192", false],
    ["http://localhost", "linchkit_session_80", false],
    ["https://localhost", "linchkit_session", true],
    ["https://localhost:8443", "linchkit_session_8443", true],
  ] as const) {
    const origin = new URL(url);
    const login = sessionCookie(credential, { origin });
    const logout = clearSessionCookie({ origin });
    expect(login.startsWith(`${name}=${credential.token};`)).toBe(true);
    expect(logout.startsWith(`${name}=;`)).toBe(true);
    for (const value of [login, logout]) {
      expect(value).toContain("Path=/; HttpOnly; SameSite=Strict");
      expect(value.includes("; Secure")).toBe(secure);
    }
    expect(logout).toContain("Max-Age=0");
  }
});

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "each deployment authenticates and revokes only its own session cookie",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated test database required");
    const database = createDatabase(databaseUrl);
    const originA = new URL("http://localhost:3191");
    const originB = new URL("http://localhost:3192");
    const a = createIdentityStore(database.orm, originA);
    const b = createIdentityStore(database.orm, originB);
    const account = {
      organization: crypto.randomUUID(),
      username: "operator",
      password: crypto.randomUUID(),
      grants: ["read_material"],
    };
    try {
      await migrateDatabase(database);
      await a.bootstrap(account);
      const credentialA = await a.signIn(account);
      const credentialB = await b.signIn(account);
      if (!credentialA || !credentialB) throw new Error("Expected signed-in sessions");
      const cookie = [
        sessionCookie(credentialA, { origin: originA }).split(";")[0],
        sessionCookie(credentialB, { origin: originB }).split(";")[0],
      ].join("; ");
      const requestA = new Request(originA, { headers: { cookie } });
      const requestB = new Request(originB, { headers: { cookie } });
      expect((await a.authenticate(requestA))?.credentialId).toBe(credentialA.id);
      expect((await b.authenticate(requestB))?.credentialId).toBe(credentialB.id);
      await b.signOut(requestB);
      expect(await b.authenticate(requestB)).toBeNull();
      expect((await a.authenticate(requestA))?.credentialId).toBe(credentialA.id);
    } finally {
      await database.close();
    }
  },
);
