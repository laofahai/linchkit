import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hostedHandler } from "./hosted";
import { createIdentityStore } from "./identity";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "browser and authenticated CLI/MCP share a versioned model, scope and revocation",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated integration database required");
    if (!(await Bun.file(new URL("./web/dist/sign-in-200.html", import.meta.url)).exists())) {
      const entry = Bun.fileURLToPath(new URL("./frontend/build.tsx", import.meta.url));
      const build = Bun.spawn([process.execPath, "--no-env-file", entry], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await build.exited) !== 0) throw new Error("Failed to build the hosted test frontend");
    }
    const database = createDatabase(databaseUrl);
    const identity = createIdentityStore(database.orm);
    const organization = `integration-${crypto.randomUUID()}`;
    const username = "operator";
    const password = `test-${crypto.randomUUID()}`;
    const privileges = ["calculate_order_total", "host_read"];
    let handler: (request: Request) => Promise<Response> = async () =>
      new Response(null, { status: 503 });
    const web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => handler(request),
    });
    const mcp = new Client({ name: "hosted-proof", version: "1" });
    try {
      await migrateDatabase(database);
      const pack = await installedPack(
        database,
        Bun.fileURLToPath(new URL("./templates/pack.ts", import.meta.url)),
      );
      const options = {
        database,
        pack,
        origin: web.url,
        revision: "test",
      };
      handler = hostedHandler(options);
      await identity.bootstrap({ organization, username, password, grants: privileges });

      function request(path: string, init?: RequestInit) {
        return fetch(new URL(path, web.url), { ...init, redirect: "manual" });
      }
      expect((await request("/readyz")).status).toBe(200);
      expect((await request("/api/model")).status).toBe(401);
      expect((await request("/api/skill")).status).toBe(401);
      expect(await (await request("/")).text()).toContain("登录 LinchKit");
      const investigationPath = "/investigations?job=52fb27db-bc98-4322-83d1-7c6d1f1b23ad";
      const investigationSignIn = await request(investigationPath);
      const signInHtml = await investigationSignIn.text();
      expect(signInHtml).toContain("page=investigations");
      const css = signInHtml.match(/href="(\/ui\/assets\/[\w-]+\.css)"/)?.[1];
      if (!css) throw new Error("Build the shared shadcn frontend before the hosted tests");
      const style = await request(css);
      expect(style.status).toBe(200);
      expect(style.headers.get("content-type")).toContain("css");
      expect(await (await request("/account")).text()).toContain(
        'action="/api/sign-in?page=account"',
      );
      const failed = await request("/api/sign-in?list=read_order&state=pending", {
        method: "POST",
        headers: { origin: web.url.origin },
        body: new URLSearchParams({ organization, username, password: "incorrect" }),
      });
      expect(failed.status).toBe(401);
      const failurePage = await failed.text();
      expect(failurePage).toContain('role="alert"');
      expect(failurePage).toContain('action="/api/sign-in?list=read_order&amp;state=pending"');
      const queueLogin = await request("/api/sign-in?list=read_order&state=pending", {
        method: "POST",
        headers: { origin: web.url.origin },
        body: new URLSearchParams({ organization, username, password }),
      });
      expect(queueLogin.status).toBe(303);
      expect(queueLogin.headers.get("location")).toBe("/?list=read_order&state=pending");
      const deepLink = "?view=read_order&id=7";
      const signInPage = await request(`/${deepLink}&next=https://elsewhere.example`);
      expect(signInPage.headers.get("content-type")).toContain("text/html");
      expect(await signInPage.text()).toContain('action="/api/sign-in?view=read_order&amp;id=7"');
      const login = await request(`/api/sign-in${deepLink}&next=https://elsewhere.example`, {
        method: "POST",
        headers: { origin: web.url.origin },
        body: new URLSearchParams({ organization, username, password }),
      });
      expect(login.status).toBe(303);
      expect(login.headers.get("location")).toBe(`/${deepLink}`);
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("Missing session cookie");
      const skill = await request("/api/skill", { headers: { cookie } });
      expect(skill.status).toBe(200);
      expect(skill.headers.get("content-disposition")).toBe('attachment; filename="SKILL.md"');
      expect(skill.headers.get("cache-control")).toBe("no-store");
      const skillText = await skill.text();
      expect(skillText).toContain("name: linchkit-runtime");
      expect(skillText).toContain("linchkit://app/catalog");
      expect(skillText).not.toContain(organization);
      expect(skillText).not.toContain(cookie);
      const workspace = await (await request("/", { headers: { cookie } })).text();
      for (const path of ["/account", "/definition", investigationPath]) {
        const page = await request(path, { headers: { cookie } });
        expect(page.status).toBe(path === investigationPath ? 403 : 200);
        expect(await page.text()).toBe(workspace);
      }
      expect((await request("/investigations.js", { headers: { cookie } })).status).toBe(404);
      expect((await request("/design.css", { headers: { cookie } })).status).toBe(404);
      const script = workspace.match(/src="(\/ui\/assets\/[\w-]+\.js)"/)?.[1];
      if (!script) throw new Error("Missing the built workspace entry");
      const bundle = await request(script);
      expect(bundle.status).toBe(200);
      expect(bundle.headers.get("cache-control")).toContain("immutable");
      expect(bundle.headers.get("content-type")).toContain("javascript");
      expect((await request("/ui/assets/missing.js")).status).toBe(404);
      const post = (path: string, value: object, origin?: string) =>
        request(path, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) },
          body: JSON.stringify(value),
        });
      const input = { quantity: 3, unit_price: 10 };
      const action = "/api/actions/calculate_order_total";
      expect((await post(action, input)).status).toBe(403);
      expect((await post(action, input, "https://untrusted.example")).status).toBe(403);
      expect((await post(action, { ...input, quantity: "3" }, web.url.origin)).status).toBe(400);
      const browserResult = await (await post(action, input, web.url.origin)).json();
      expect(browserResult).toMatchObject({
        ok: true,
        modelVersion: "1",
        report: { output: { subtotal_cents: 30 } },
      });

      expect(
        (await post("/api/delegations", { grants: ["host_read"], ttlSeconds: 90 }, web.url.origin))
          .status,
      ).toBe(403);
      const issue = await post(
        "/api/delegations",
        { grants: ["calculate_order_total"], ttlSeconds: 300 },
        web.url.origin,
      );
      expect(issue.status).toBe(201);
      const credential = (await issue.json()) as { id: string; token: string };
      expect(
        (await request("/api/skill", { headers: { authorization: `Bearer ${credential.token}` } }))
          .status,
      ).toBe(403);
      const env = { LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: credential.token };
      const cli = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "v2/cli.ts",
          "calculate_order_total",
          "--quantity",
          "3",
          "--unit_price",
          "10",
        ],
        {
          env: { ...process.env, ...env },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await new Response(cli.stdout).json()).toEqual(browserResult);
      expect(await cli.exited).toBe(0);
      await mcp.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["--no-env-file", "v2/mcp.ts"],
          env,
        }),
      );
      expect((await mcp.listTools()).tools.map(({ name }) => name)).toEqual([
        "calculate_order_total",
      ]);
      const mcpResult = await mcp.callTool({ name: "calculate_order_total", arguments: input });
      expect(mcpResult.structuredContent).toEqual({ subtotal_cents: 30 });
      expect((await mcp.listTools()).tools[0]?.outputSchema).toEqual(
        (await (await request("/api/model", { headers: { cookie } })).json()).operations[0]
          .outputSchema,
      );
      expect(mcpResult.content).toEqual([{ type: "text", text: JSON.stringify(browserResult) }]);
      // A connected client must rediscover a model after a regular release, too.
      handler = hostedHandler({ ...options, pack: { ...pack, version: "版本 2+" } });
      const stale = await mcp.callTool({ name: "calculate_order_total", arguments: input });
      expect(stale).toMatchObject({
        isError: true,
        content: [{ text: JSON.stringify({ ok: false, error: "model_changed" }) }],
      });
      await mcp.listTools();
      const fresh = await mcp.callTool({ name: "calculate_order_total", arguments: input });
      expect(fresh.structuredContent).toEqual({ subtotal_cents: 30 });
      handler = hostedHandler({
        ...options,
        pack: { ...pack, version: "版本 2+" },
        generation: "1",
      });
      expect(await mcp.callTool({ name: "calculate_order_total", arguments: input })).toMatchObject(
        {
          isError: true,
          content: [{ text: JSON.stringify({ ok: false, error: "model_changed" }) }],
        },
      );
      await mcp.listTools();
      expect(
        (await mcp.callTool({ name: "calculate_order_total", arguments: input })).isError,
      ).toBe(false);
      handler = hostedHandler(options);
      expect(await mcp.callTool({ name: "calculate_order_total", arguments: input })).toMatchObject(
        {
          isError: true,
          content: [{ text: JSON.stringify({ ok: false, error: "model_changed" }) }],
        },
      );
      expect(
        (
          await request("/api/delegations", {
            method: "POST",
            headers: {
              authorization: `Bearer ${credential.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ grants: ["calculate_order_total"], ttlSeconds: 300 }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(`/api/delegations/${credential.id}`, {
            method: "DELETE",
            headers: { cookie, origin: web.url.origin },
          })
        ).status,
      ).toBe(200);
      await expect(mcp.listTools()).rejects.toThrow("LinchKit rejected this credential");
    } finally {
      await mcp.close();
      await web.stop(true);
      await database.close();
    }
  },
  15000,
);
