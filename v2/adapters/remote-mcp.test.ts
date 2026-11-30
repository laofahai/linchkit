import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { hostedHandler } from "../hosted";
import { createIdentityStore, sessionCookie } from "../identity";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createPack } from "../templates/pack";
import { remoteMcpHandler } from "./remote-mcp";

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "remote MCP uses a live delegated identity for each request and pins the model per session",
  async () => {
    if (!databaseUrl) throw new Error("A dedicated integration database is required");
    const database = createDatabase(databaseUrl);
    let dispatch = async (_request: Request) => new Response(null, { status: 503 });
    const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => dispatch(r) });
    const identity = createIdentityStore(database.orm, web.url);
    const target = new URL("/mcp", web.url);
    const clients: Client[] = [];
    async function connect(token: string) {
      const transport = new StreamableHTTPClientTransport(target, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "remote-agent", version: "1" });
      clients.push(client);
      await client.connect(transport);
      return { client, transport };
    }
    async function probe(
      token: string,
      sessionId: string,
      method = "POST",
      extra: Record<string, string> = {},
    ) {
      return fetch(target, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "mcp-session-id": sessionId,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...extra,
        },
        ...(method === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) }
          : {}),
      });
    }
    try {
      await migrateDatabase(database);
      const options = { pack: createPack(), database, origin: web.url, revision: "test" };
      dispatch = hostedHandler({ ...options, generation: "old" });
      const user = {
        organization: `mcp-${crypto.randomUUID()}`,
        username: "member",
        password: crypto.randomUUID(),
      };
      const action = "calculate_order_total";
      const grants = [action];
      await identity.bootstrap({ ...user, grants });
      const session = await identity.signIn(user);
      if (!session) throw new Error("Missing browser session");
      const cookie = sessionCookie(session, { origin: web.url }).split(";")[0] ?? "";
      const owner = await identity.authenticate(new Request(web.url, { headers: { cookie } }));
      if (!owner) throw new Error("Missing owner");
      const a = await identity.createDelegation(owner, { grants, ttlSeconds: 300 });
      const b = await identity.createDelegation(owner, { grants, ttlSeconds: 300 });
      expect((await fetch(target, { headers: { cookie } })).status).toBe(401);
      const first = await connect(a.token);
      const second = await connect(b.token);
      const id = first.transport.sessionId;
      if (!id) throw new Error("Missing MCP session ID");
      expect(second.transport.sessionId).not.toBe(id);
      expect((await first.client.listTools()).tools.map((t) => t.name)).toEqual(grants);
      expect((await first.client.listResources()).resources[0]?.uri).toBe("linchkit://app/catalog");
      const invoke = { name: action, arguments: { quantity: 3, unit_price: 4 } };
      expect((await first.client.callTool(invoke)).structuredContent).toEqual({
        subtotal_cents: 12,
      });
      expect((await probe(b.token, id)).status).toBe(404);
      expect((await probe(b.token, id, "DELETE")).status).toBe(404);
      expect((await probe(a.token, id, "GET", { origin: "https://wrong.example" })).status).toBe(
        403,
      );
      expect(
        (
          await dispatch(
            new Request(target, {
              headers: { host: "wrong.example", authorization: `Bearer ${a.token}` },
            }),
          )
        ).status,
      ).toBe(403);
      expect((await probe(a.token, id, "GET")).status).toBe(405);
      await identity.revokeDelegation(owner, a.id);
      for (const method of ["POST", "GET", "DELETE"])
        expect((await probe(a.token, id, method)).status).toBe(401);
      expect((await second.client.callTool(invoke)).structuredContent).toEqual({
        subtotal_cents: 12,
      });
      dispatch = hostedHandler({ ...options, generation: "new" });
      await expect(second.client.callTool(invoke)).rejects.toMatchObject({ code: 404 });
      const next = await connect(b.token);
      const catalog = await next.client.readResource({ uri: "linchkit://app/catalog" });
      expect(catalog.contents[0]).toMatchObject({
        text: expect.stringContaining('"generation":"new"'),
      });
      const closing = next.transport.sessionId;
      if (!closing) throw new Error("Missing replacement session");
      await next.transport.terminateSession();
      expect((await probe(b.token, closing, "POST")).status).toBe(404);
      const reduced = await connect(b.token);
      await identity.setPrincipalGrants(owner, { principalId: owner.principalId, grants: [] });
      await expect(reduced.client.callTool(invoke)).rejects.toMatchObject({ code: 404 });
      const restricted = await connect(b.token);
      expect((await restricted.client.listTools()).tools).toEqual([]);
      expect(await restricted.client.callTool(invoke)).toMatchObject({ isError: true });
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await web.stop(true);
      await database.close();
    }
  },
  15000,
);

test("a concurrent session close preserves the running action response and can retry after it drains", async () => {
  const origin = new URL("http://127.0.0.1:31415");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const actor = {
    id: "delegate",
    principalId: "owner",
    credentialId: "delegate",
    organization: "test",
    scope: "test",
    kind: "agent" as const,
    role: "agent" as const,
    grants: ["process_record"],
  };
  let calls = 0;
  const dispatch = remoteMcpHandler({
    origin,
    identity: {
      async authenticate() {
        return actor;
      },
    },
    pack: {
      name: "Warehouse",
      version: "1",
      operations: [
        {
          name: "process_record",
          title: "Process a record",
          description: "Register the terminal result.",
          input: { name: "record", label: "Record" },
          async inspect(_actor, record) {
            calls++;
            started.resolve();
            await release.promise;
            return { record, summary: "Registered", findings: [] };
          },
        },
      ],
    },
  });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { authorization: "Bearer fixture" } },
    fetch: (url, init) => dispatch(new Request(url, init)),
  });
  const client = new Client({ name: "worker", version: "1" });
  try {
    await client.connect(transport);
    await client.listTools();
    const call = client.callTool({ name: "process_record", arguments: { record: "R1" } });
    // A failing assertion closes the SDK client, which rejects any pending call.
    void call.catch(() => {});
    await started.promise;
    const closeError = await transport.terminateSession().then(
      () => undefined,
      (error) => error,
    );
    release.resolve();
    expect(await Promise.race([call, Bun.sleep(1200).then(() => "receipt missing")])).toMatchObject(
      { isError: false },
    );
    expect(closeError).toMatchObject({ code: 409 });
    expect(calls).toBe(1);
    await transport.terminateSession();
    expect(transport.sessionId).toBeUndefined();
  } finally {
    release.resolve();
    await client.close();
  }
});

test("remote receipt reads pass the delegated identity to the receipt lookup on every authorized request", async () => {
  const origin = new URL("http://127.0.0.1:3190");
  const actor = {
    id: "agent-id",
    credentialId: "agent-id",
    principalId: "user-id",
    organization: "test",
    scope: "test",
    kind: "agent" as const,
    role: "agent" as const,
    grants: ["archive_record"],
  };
  const readBy: string[] = [];
  let active = true;
  const dispatch = remoteMcpHandler({
    origin,
    identity: {
      async authenticate() {
        return active ? actor : null;
      },
    },
    pack: { name: "Warehouse", version: "1", operations: [] },
    async hostReceipt(identity, operation, requestKey) {
      readBy.push(identity.credentialId);
      return {
        operation,
        requestKey,
        status: "verified",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      };
    },
  });
  const client = new Client({ name: "receipts", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { authorization: "Bearer fixture" } },
    fetch: (url, init) => dispatch(new Request(url, init)),
  });
  try {
    await client.connect(transport);
    expect((await client.listResourceTemplates()).resourceTemplates).toMatchObject([
      { name: "host_attempt_receipt" },
    ]);
    const uri = "linchkit://app/host-attempts/archive_record/fixture-1";
    const { contents } = await client.readResource({ uri });
    expect(contents).toMatchObject([{ uri, text: expect.stringContaining('"status":"verified"') }]);
    active = false;
    await expect(client.readResource({ uri })).rejects.toMatchObject({ code: 401 });
    expect(readBy).toEqual(["agent-id"]);
  } finally {
    await client.close();
  }
});
