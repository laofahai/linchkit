import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { channelClient } from "../channel-client";
import { createRuntime, type Operation } from "../core";
import { mcpServer } from "./mcp";

test("MCP invalidates a listed hot catalog and cancels active polling on disconnect", async () => {
  const notification = Promise.withResolvers<void>();
  const resourcesChanged = Promise.withResolvers<void>();
  const polling = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let generation = "first";
  let checks = 0;
  const server = mcpServer({
    async describe() {
      return { name: "pack", version: "1", generation, operations: [] };
    },
    async invoke() {
      return { ok: false, error: "invalid_input" };
    },
    async currentGeneration(signal) {
      if (++checks === 1) return generation;
      polling.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            stopped.resolve();
            resolve();
          },
          { once: true },
        ),
      );
      return generation;
    },
  });
  const client = new Client({ name: "hot-catalog", version: "1" });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => notification.resolve());
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () =>
    resourcesChanged.resolve(),
  );
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(left);
    await client.connect(right);
    await client.listTools();
    await client.listResources();
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    await expect(
      client.readResource({ uri: "linchkit://app/host-attempts/edit_item/KEY-1" }),
    ).rejects.toMatchObject({ code: -32002 });
    generation = "second";
    await Promise.all([notification.promise, resourcesChanged.promise]);
    await polling.promise;
    await client.close();
    await stopped.promise;
    expect(checks).toBe(2);
  } finally {
    await client.close();
    await server.close();
  }
}, 8000);

test("a static remote catalog does not start a version poll", async () => {
  let checks = 0;
  const server = mcpServer({
    async describe() {
      return { name: "pack", version: "1", operations: [] };
    },
    async invoke() {
      return { ok: false, error: "invalid_input" };
    },
    async currentGeneration() {
      checks++;
      return undefined;
    },
  });
  const client = new Client({ name: "static-catalog", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(left);
    await client.connect(right);
    await client.listTools();
    await Bun.sleep(1650);
    expect(checks).toBe(0);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP resources respect grants and reading them cannot rebind a stale tool schema", async () => {
  const operation: Operation = {
    name: "edit_item",
    title: "Edit item",
    description: "Edit a stock item",
    entityView: { name: "item", title: "Stock item", source: "native", role: "edit" },
    input: { name: "record", label: "Record" },
    async inspect() {
      return null;
    },
  };
  const pack = {
    name: "Inventory",
    version: "1",
    operations: [
      operation,
      { ...operation, name: "list_alerts", entityView: undefined },
      { ...operation, name: "approve", requiresHuman: true },
    ],
  };
  let grants = ["edit_item", "list_alerts", "approve"];
  let generation = "one";
  let calls = 0;
  const receiptReads: string[] = [];
  const receipt = {
    operation: "edit_item",
    requestKey: "KEY-1",
    status: "verified",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const runtime = createRuntime(pack, { scope: "warehouse", kind: "agent", grants });
      if (new URL(request.url).pathname === "/api/model")
        return Response.json({
          name: pack.name,
          version: pack.version,
          generation,
          operations: runtime.catalog,
        });
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/host-attempts/") && request.method === "GET") {
        receiptReads.push(path);
        return path === "/api/host-attempts/edit_item/KEY-1"
          ? Response.json(receipt)
          : new Response(null, { status: 404 });
      }
      if (request.method !== "POST") return Response.json({ generation });
      calls++;
      return request.headers.get("X-LinchKit-Generation") === generation
        ? Response.json({ ok: false, error: "record_unavailable" })
        : Response.json({ ok: false, error: "model_changed" }, { status: 409 });
    },
  });
  const server = mcpServer(
    channelClient({ LINCHKIT_URL: host.url.origin, LINCHKIT_TOKEN: "test" }),
  );
  const client = new Client({ name: "inventory-agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const index = "linchkit://app/catalog";
  const item = "linchkit://app/entities/item";
  async function read(uri: string) {
    const { contents } = await client.readResource({ uri });
    const content = contents[0];
    if (!content || !("text" in content)) throw new Error("Expected a text resource");
    return JSON.parse(content.text);
  }
  try {
    await server.connect(left);
    await client.connect(right);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "edit_item",
      "list_alerts",
    ]);
    generation = "two";
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual([index, item]);
    expect(await read(index)).toMatchObject({
      name: "Inventory",
      generation: "two",
      entities: [{ name: "item", source: "native", tools: ["edit_item"] }],
      applicationTools: [{ name: "list_alerts" }],
    });
    expect((await read(item)).operations.map((op: { name: string }) => op.name)).toEqual([
      "edit_item",
    ]);
    const prefix = "linchkit://app/host-attempts/";
    expect((await client.listResourceTemplates()).resourceTemplates).toMatchObject([
      { uriTemplate: `${prefix}{operation}/{requestKey}` },
    ]);
    expect(await read(`${prefix}edit_item/KEY-1`)).toEqual(receipt);
    await expect(read(`${prefix}edit_item/missing`)).rejects.toMatchObject({ code: -32002 });
    for (const invalid of [
      "edit_item/%2F",
      "edit_item/KEY-1?other",
      "edit_item/KEY-1#x",
      "edit_item/KEY-1/extra",
      "../KEY-1",
      "edit_item/",
    ]) {
      await expect(read(prefix + invalid)).rejects.toMatchObject({ code: -32002 });
    }
    expect(receiptReads).toEqual([
      "/api/host-attempts/edit_item/KEY-1",
      "/api/host-attempts/edit_item/missing",
    ]);
    expect(calls).toBe(0);
    const result = await client.callTool({ name: "edit_item", arguments: { record: "1" } });
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "model_changed" }) }],
    });
    expect(calls).toBe(1);
    grants = ["list_alerts"];
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual([index]);
    await expect(read(item)).rejects.toMatchObject({ code: -32002 });
    await expect(read("linchkit://app/entities/unknown")).rejects.toMatchObject({ code: -32002 });
  } finally {
    await client.close();
    await server.close();
    await host.stop(true);
  }
});

test("ending stdio closes a live generation poll without waiting for the HTTP timeout", async () => {
  const polling = Promise.withResolvers<void>();
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/model")
        return Response.json({ name: "pack", version: "1", generation: "live", operations: [] });
      polling.resolve();
      return new Promise<Response>((resolve) =>
        request.signal.addEventListener("abort", () => resolve(new Response(null)), { once: true }),
      );
    },
  });
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", Bun.fileURLToPath(new URL("../mcp.ts", import.meta.url))],
    {
      env: { ...process.env, LINCHKIT_URL: host.url.origin, LINCHKIT_TOKEN: "fixture" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    for (const request of [
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "stdio-fixture", version: "1" },
        },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
    ])
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
    child.stdin.flush();
    await Promise.race([
      polling.promise,
      Bun.sleep(5000).then(() => {
        throw new Error("No generation poll");
      }),
    ]);
    child.stdin.end();
    expect(await Promise.race([child.exited, Bun.sleep(1800).then(() => "still running")])).toBe(0);
  } finally {
    child.kill();
    await host.stop(true);
    await child.exited;
  }
}, 9000);
