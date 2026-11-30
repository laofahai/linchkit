import { expect, test } from "bun:test";
import type { IndustryPack } from "./core";
import type { Model } from "./frontend/api";
import { hostedHandler } from "./hosted";
import { createIdentityStore } from "./identity";
import { modelPrecondition } from "./model-precondition";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "browser actions keep the identity that prepared the catalog across replicas",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL test database required");
    const database = createDatabase(url);
    const peerDatabase = createDatabase(url);
    const origin = new URL("http://127.0.0.1:31005");
    const grants = ["record_approval"];
    const dispatched: string[] = [];
    const pack: IndustryPack = {
      name: "Approval fixture",
      version: "1",
      operations: [
        {
          name: "record_approval",
          title: "Record approval",
          description: "Record fixture identity",
          inputSchema: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
          },
          async execute(actor) {
            dispatched.push(`${actor.scope}/${actor.principalId}`);
            return { record: "fixture", summary: "Recorded", findings: [] };
          },
        },
      ],
    };
    const options = { origin, pack, revision: "test-release", generation: "shared-generation" };
    const original = hostedHandler({ ...options, database });
    const replica = hostedHandler({ ...options, database: peerDatabase });
    const identity = createIdentityStore(database.orm, origin);
    const scope = `web-${crypto.randomUUID()}`;
    const otherScope = `web-${crypto.randomUUID()}`;

    async function signIn(organization: string, username: string) {
      const account = { organization, username, password: crypto.randomUUID() };
      await identity.bootstrap({ ...account, grants });
      const response = await original(
        new Request(new URL("/api/sign-in", origin), {
          method: "POST",
          headers: { origin: origin.origin },
          body: new URLSearchParams(account),
        }),
      );
      expect(response.status).toBe(303);
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("Missing fixture login cookie");
      return cookie;
    }

    async function model(cookie: string): Promise<Model & { actorScope: string }> {
      const response = await original(
        new Request(new URL("/api/model", origin), { headers: { cookie } }),
      );
      expect(response.status).toBe(200);
      const prepared: Model = await response.json();
      if (!prepared.actorScope) throw new Error("Missing actor scope for fixture browser catalog");
      return { ...prepared, actorScope: prepared.actorScope };
    }

    function submit(cookie: string, prepared: Model) {
      return replica(
        new Request(new URL("/api/actions/record_approval", origin), {
          method: "POST",
          headers: {
            cookie,
            origin: origin.origin,
            "content-type": "application/json",
            ...modelPrecondition(prepared, prepared.actorScope),
          },
          body: "{}",
        }),
      );
    }

    try {
      await migrateDatabase(database);
      const operator = await signIn(scope, "operator");
      const colleague = await signIn(scope, "colleague");
      const foreign = await signIn(otherScope, "operator");
      const prepared = await model(operator);
      const current = await model(colleague);
      expect(prepared.actorScope).toMatch(new RegExp(`^${scope}/`));
      expect(current.actorScope).not.toBe(prepared.actorScope);
      expect(current.generation).toBe(prepared.generation);
      for (const newCookie of [colleague, foreign]) {
        const blocked = await submit(newCookie, prepared);
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toEqual({ ok: false, error: "identity_changed" });
      }
      expect(dispatched).toEqual([]);
      expect((await submit(operator, prepared)).status).toBe(200);
      expect((await submit(colleague, current)).status).toBe(200);
      expect(dispatched).toEqual([prepared.actorScope, current.actorScope]);
    } finally {
      await Promise.all([database.close(), peerDatabase.close()]);
    }
  },
);
