import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpServer } from "./adapters/mcp";
import { channelClient } from "./channel-client";
import { hostedApplication } from "./hosted-application";
import { createIdentityStore } from "./identity";
import { type ActionModelVersion, modelPrecondition } from "./model-precondition";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "immutable releases share a model identity and fence stale Web and MCP actions",
  async () => {
    if (!url) throw new Error("Dedicated test PostgreSQL required");
    const directory = await mkdtemp(join(tmpdir(), "lk-release-model-"));
    const database = createDatabase(url);
    const replicaDatabase = createDatabase(url);
    const applications: Awaited<ReturnType<typeof hostedApplication>>[] = [];
    let active: (typeof applications)[number] | undefined;
    const web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => active?.fetch(request) ?? new Response(null, { status: 503 }),
    });
    const identity = createIdentityStore(database.orm);
    const mcp = new Client({ name: "release-fixture", version: "1" });
    let bridge: ReturnType<typeof mcpServer> | undefined;
    const organization = `release-${crypto.randomUUID()}`;
    const username = "operator";
    const password = `test-${crypto.randomUUID()}`;
    const action = "run_release_fixture";
    const marker = join(directory, "dispatched");
    try {
      await migrateDatabase(database);
      await identity.bootstrap({ organization, username, password, grants: [action] });
      for (const build of [1, 2]) {
        const modulePath = join(directory, `pack-${build}.ts`);
        await Bun.write(
          modulePath,
          `
        export function createPack() {
          return {
            name: "Release fixture", namespace: ${JSON.stringify(organization)}, version: "1",
            operations: [{
              name: ${JSON.stringify(action)}, title: "Run fixture", description: "Record the active build",
              inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
              async execute() {
                await Bun.write(${JSON.stringify(marker)}, String(${build}));
                return { record: "fixture", summary: "Dispatched", findings: [], output: { build: ${build} } };
              },
            }],
          };
        }
      `,
        );
      }
      async function release(build: number, revision: string, connection = database) {
        const application = await hostedApplication({
          database: connection,
          modulePath: join(directory, `pack-${build}.ts`),
          settings: () => ({ origin: web.url, revision }),
          watch: false,
        });
        applications.push(application);
        return application;
      }
      const first = await release(1, "artifact-a");
      const replica = await release(1, "artifact-a", replicaDatabase);
      const next = await release(2, "artifact-b");
      active = first;
      const request = (path: string, init?: RequestInit) =>
        fetch(new URL(path, web.url), { ...init, redirect: "manual" });
      const login = await request("/api/sign-in", {
        method: "POST",
        headers: { origin: web.url.origin },
        body: new URLSearchParams({ organization, username, password }),
      });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("Missing fixture session");
      const model = async (): Promise<ActionModelVersion> =>
        (await request("/api/model", { headers: { cookie } })).json();
      const post = (path: string, body: object, extra?: Record<string, string>) =>
        request(path, {
          method: "POST",
          headers: { origin: web.url.origin, "content-type": "application/json", cookie, ...extra },
          body: JSON.stringify(body),
        });
      const before = await model();
      active = replica;
      expect(await model()).toMatchObject(before);
      const issue = await post("/api/delegations", { grants: [action], ttlSeconds: 300 });
      expect(issue.status).toBe(201);
      const credential: { token: string } = await issue.json();
      bridge = mcpServer(
        channelClient({ LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: credential.token }),
      );
      const [left, right] = InMemoryTransport.createLinkedPair();
      await bridge.connect(left);
      await mcp.connect(right);
      expect((await mcp.listTools()).tools.map(({ name }) => name)).toEqual([action]);

      active = next;
      const actionPath = `/api/actions/${action}`;
      const stale = await post(actionPath, {}, modelPrecondition(before));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ ok: false, error: "model_changed" });
      expect(await mcp.callTool({ name: action, arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "model_changed" }) }],
      });
      expect(await Bun.file(marker).exists()).toBe(false);
      const after = await model();
      expect(typeof before.generation).toBe("string");
      expect(after).toMatchObject({ version: before.version, generation: expect.any(String) });
      expect(after.generation).not.toBe(before.generation);
      await mcp.listTools();
      expect(await mcp.callTool({ name: action, arguments: {} })).toMatchObject({
        isError: false,
        structuredContent: { build: 2 },
      });
      expect(await Bun.file(marker).text()).toBe("2");

      active = await release(1, "dev");
      const legacy = modelPrecondition(await model());
      expect(legacy).toEqual({ "X-LinchKit-Model-Version": "1" });
      expect((await post(actionPath, {}, legacy)).status).toBe(200);
      expect(await Bun.file(marker).text()).toBe("1");
    } finally {
      await mcp.close();
      await bridge?.close();
      await web.stop(true);
      await Promise.all(applications.map((app) => app.close()));
      await Promise.all([database.close(), replicaDatabase.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  },
);
