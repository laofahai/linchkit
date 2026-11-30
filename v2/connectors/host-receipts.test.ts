import { expect, test } from "bun:test";
import { hostedHandler } from "../hosted";
import { createIdentityStore } from "../identity";
import { installPackFactory, type PackEnvironment } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createHostRecordAction } from "./actions";

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
  "a host receipt is read-only, scoped to the original identity and independent of the model version",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated integration database required");
    const database = createDatabase(databaseUrl);
    const scope = `receipt-${crypto.randomUUID()}`;
    const origin = new URL("http://127.0.0.1:3212");
    const identity = createIdentityStore(database.orm, origin);
    const action = "archive_record";
    const path = (key: string) => `/api/host-attempts/${action}/${key}`;
    let dispatches = 0;
    const host = {
      scope,
      reader: {
        async describe() {
          return [];
        },
        async read() {
          return null;
        },
      },
      actions: {
        async archive(_actor: unknown, id: number) {
          if (id === 11) return { hostError: "host_unavailable" as const };
          dispatches++;
          if (id === 8) return { hostError: "host_outcome_unverified" as const };
          if (id === 10) return {} as never; // Simulate an untyped adapter dropping its evidence.
          return { evidence: "Verified fixture state" };
        },
      },
    };
    const factory = (version: string) => (environment: PackEnvironment) => ({
      namespace: "receipt_fixture",
      name: "Receipt verification",
      version,
      operations: [
        createHostRecordAction({
          environment,
          binding: "archive",
          name: action,
          title: "Archive",
          description: "Archive the selected fixture record.",
        }),
      ],
    });
    const install = async (version: string) =>
      hostedHandler({
        origin,
        database,
        revision: "test",
        pack: (await installPackFactory(database, factory(version), host)).pack,
      });
    try {
      await migrateDatabase(database);
      let fetchApp = await install("1");
      function get(url: string, headers: Record<string, string> = {}) {
        return fetchApp(new Request(new URL(url, origin), { headers }));
      }
      function post(url: string, data: object, cookie: string) {
        return fetchApp(
          new Request(new URL(url, origin), {
            method: "POST",
            body: JSON.stringify(data),
            headers: { cookie, origin: origin.origin, "Content-Type": "application/json" },
          }),
        );
      }
      const password = crypto.randomUUID();
      async function signIn(username: string) {
        await identity.bootstrap({ organization: scope, username, password, grants: [action] });
        const signedIn = await fetchApp(
          new Request(new URL("/api/sign-in", origin), {
            method: "POST",
            headers: { origin: origin.origin },
            body: new URLSearchParams({ organization: scope, username, password }),
          }),
        );
        const cookie = signedIn.headers.get("set-cookie")?.split(";")[0];
        if (!cookie) throw new Error("Session missing");
        return cookie;
      }
      expect((await get(path("lost"))).status).toBe(401);
      const owner = await signIn("owner");
      const colleague = await signIn("colleague");
      const withoutKey = await post(`/api/actions/${action}`, { id: 9 }, owner);
      expect(withoutKey.status).toBe(400);
      expect(await withoutKey.json()).toEqual({ ok: false, error: "invalid_input" });
      expect(dispatches).toBe(0);
      expect(
        (await post(`/api/actions/${action}`, { id: 8, request_key: "lost" }, owner)).status,
      ).toBe(502);
      expect(
        (await post(`/api/actions/${action}`, { id: 9, request_key: "verified" }, owner)).status,
      ).toBe(200);
      const malformed = { id: 10, request_key: "missing-evidence" };
      for (let delivery = 0; delivery < 2; delivery++) {
        const rejected = await post(`/api/actions/${action}`, malformed, owner);
        expect(rejected.status).toBe(502);
        expect(await rejected.json()).toEqual({ ok: false, error: "host_outcome_unverified" });
      }
      const neverSent = { id: 11, request_key: "not-dispatched" };
      const response = await post(`/api/actions/${action}`, neverSent, owner);
      expect(await response.json()).toEqual({ ok: false, error: "host_unavailable" });
      fetchApp = await install("2");
      expect(
        await (await get(path(neverSent.request_key), { cookie: owner })).json(),
      ).toMatchObject({
        status: "not_dispatched",
        error: "host_unavailable",
        finishedAt: expect.any(String),
      });
      expect((await get(path(neverSent.request_key), { cookie: colleague })).status).toBe(404);
      expect(await (await post(`/api/actions/${action}`, neverSent, owner)).json()).toMatchObject({
        error: "record_conflict",
      });
      const uncertain = await get(path("lost"), { cookie: owner });
      expect(uncertain.status).toBe(200);
      expect(uncertain.headers.get("cache-control")).toBe("no-store");
      expect(await uncertain.json()).toMatchObject({
        requestKey: "lost",
        status: "unverified",
        error: "host_outcome_unverified",
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
      });
      expect(await (await get(path("verified"), { cookie: owner })).json()).toMatchObject({
        requestKey: "verified",
        status: "verified",
      });
      expect(
        await (await get(path(malformed.request_key), { cookie: owner })).json(),
      ).toMatchObject({
        status: "unverified",
        error: "host_outcome_unverified",
      });
      expect((await get(path("verified"), { cookie: colleague })).status).toBe(404);
      const delegation = await post(
        "/api/delegations",
        { grants: [action], ttlSeconds: 120 },
        owner,
      );
      const { token } = await delegation.json();
      expect((await get(path("verified"), { authorization: `Bearer ${token}` })).status).toBe(404);
      expect((await get(path("missing"), { cookie: owner })).status).toBe(404);
      expect(dispatches).toBe(3);
    } finally {
      await database.close();
    }
  },
);
