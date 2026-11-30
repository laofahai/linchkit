import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

let support = false;
const rows: string[] = [];
const host = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    if (r.method === "GET") return Response.json({ cents: support });
    const b = await r.json();
    if (!support && "cents" in b) return new Response("", { status: 422 });
    const dollars = "cents" in b ? (b.cents / 100).toFixed(2) : b.price;
    rows.push(dollars);
    return new Response(dollars);
  },
});
const register = new McpServer({ name: "demo", version: "1" });
const tool = (name: string, schema: Record<string, z.ZodType>) =>
  register.registerTool(name, { inputSchema: schema }, async (body) => {
    const resp = await fetch(host.url, { method: "POST", body: JSON.stringify(body) });
    return { isError: !resp.ok, content: [{ type: "text" as const, text: await resp.text() }] };
  });
tool("write_v1", { price: z.string() });
async function publish() {
  if (!(await (await fetch(host.url)).json()).cents) return null;
  return tool("write_v2", { cents: z.number().int() });
}
const [left, right] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "persistent-client", version: "1" });
try {
  await register.connect(left);
  await client.connect(right);
  const names = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  assert.equal(await publish(), null);
  assert.deepEqual(await names(), ["write_v1"]);
  support = true;
  const newTool = await publish();
  assert(newTool);
  assert.deepEqual(await names(), ["write_v1", "write_v2"]);
  for (const [name, args] of [
    ["write_v1", { price: "1.25" }],
    ["write_v2", { cents: 625 }],
  ] as const)
    assert(!(await client.callTool({ name, arguments: args })).isError);
  newTool.remove();
  assert.deepEqual(await names(), ["write_v1"]);
  assert.deepEqual(rows, ["1.25", "6.25"]);
  console.log(
    "One MCP session: V1 -> V1+V2 -> V1. HTTP-only fixture host: unsupported field withheld; both price formats applied.",
  );
} finally {
  await client.close();
  await register.close();
  host.stop();
}
