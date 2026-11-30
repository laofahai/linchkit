import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { webHandler } from "./adapters/http";
import { type ActionSchema, createRuntime, type IndustryPack, type Report } from "./core";
import { demoPack, runtime } from "./demo";

test("the industry pack drives HTTP and a real stdio MCP session", async () => {
  const client = new Client({ name: "acceptance", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", Bun.fileURLToPath(new URL("./mcp.ts", import.meta.url))],
  });
  const web = webHandler(runtime);
  try {
    await client.connect(transport);
    const model = await (await web(new Request("http://localhost/api/model"))).json();
    const tools = (await client.listTools()).tools;
    expect(tools).toEqual(model.operations);
    const readiness = tools.find((tool) => tool.name === "check_dispatch_readiness");
    if (!readiness) throw new Error("Missing dispatch readiness tool");
    for (const [id, expected] of [
      ["DEMO-001", "有已知待补项"],
      ["DEMO-002", "已核对项目满足要求"],
      ["DEMO-003", "record_unavailable"],
      ["unknown", "record_unavailable"],
    ]) {
      const args = { shipment: id };
      const reply = await web(
        new Request(`http://localhost/api/actions/${readiness.name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args),
        }),
      );
      const body = await reply.json();
      const mcp = await client.callTool({ name: readiness.name, arguments: args });
      const content = mcp.content as Array<{ text: string }>;
      expect(JSON.parse(content[0]?.text ?? "null")).toEqual(body);
      expect(body.report?.summary ?? body.error).toBe(expected);
      expect(reply.status).toBe(body.ok ? 200 : 404);
      if (id === "DEMO-001")
        expect(body.report.findings.map((item: { state: string }) => item.state)).toEqual([
          "missing",
          "unknown",
        ]);
    }
  } finally {
    await client.close();
  }
});
test("pack with no grant discloses no operations; arguments cannot widen the actor scope", async () => {
  const limited = createRuntime(demoPack, { scope: "local", grants: [] });
  expect(limited.catalog).toHaveLength(0);
  expect(await limited.invoke("check_dispatch_readiness", { shipment: "DEMO-001" })).toMatchObject({
    error: "operation_unavailable",
  });
  expect(
    await runtime.invoke("check_dispatch_readiness", { shipment: "DEMO-003", scope: "other" }),
  ).toMatchObject({ error: "invalid_input" });
});

test("declared output is discoverable and checked before the runtime returns it", async () => {
  const outputSchema: ActionSchema = {
    type: "object",
    properties: { count: { type: "integer", title: "Count", minimum: 0 } },
    required: ["count"],
    additionalProperties: false,
  };
  let output: Report["output"] = { count: 0 };
  const pack: IndustryPack = {
    name: "Inventory",
    version: "1",
    operations: [
      {
        name: "count_items",
        title: "Count items",
        description: "Return the item count",
        input: { name: "location", label: "Location" },
        outputSchema,
        async inspect() {
          return { record: "shelf", summary: "", findings: [], output };
        },
      },
    ],
  };
  const runtime = createRuntime(pack, { scope: "local", grants: ["count_items"] });
  const invoke = () => runtime.invoke("count_items", { location: "shelf" });
  expect(runtime.catalog[0]?.outputSchema).toEqual(outputSchema);
  expect(await invoke()).toMatchObject({ ok: true, report: { output: { count: 0 } } });
  for (const invalid of [undefined, {}, { count: "4" }, { count: -1 }, { count: 1, extra: true }]) {
    output = invalid as Report["output"];
    expect(await invoke()).toEqual({ ok: false, error: "invalid_output" });
  }
});

test("actions only return successful reports when the complete report matches its wire contract", async () => {
  const base = { record: "one", summary: "Checked", findings: [] };
  const fixture = {
    ...base,
    findings: [{ label: "Host", state: "observed", evidence: "Read back" }],
    review: {
      proposal: "p",
      change: "Update",
      status: "pending",
      source: "local",
      metrics: [{ label: "total", value: "7" }],
      verification: "Follow up",
    },
    relations: [
      {
        field: "vendor",
        title: "Vendor",
        status: "available",
        reader: "read_vendor",
        id: 1,
        label: "Local",
      },
    ],
    creationDifferences: [{ field: "size", title: "Size", before: 0, now: 1 }],
    output: { count: 0, nested: [0, false, null, "", {}] },
  };
  let supplied: unknown;
  const op = {
    name: "fixture",
    title: "Fixture",
    description: "test",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
      additionalProperties: false as const,
    },
    async execute() {
      return supplied as Report | null;
    },
  };
  const transport = createRuntime(
    { name: "Fixture", version: "1", operations: [op] },
    { scope: "local", grants: [op.name] },
  );
  const invoke = async (value: unknown) => {
    supplied = value;
    return transport.invoke(op.name, {});
  };
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const value of [
    [],
    7,
    false,
    "",
    undefined,
    {},
    Object.create(base),
    { record: "one", output: { verified: true } },
    { hostError: "unregistered_code" },
    { ...base, record: 3 },
    { ...base, summary: null },
    { ...base, findings: [null] },
    { ...base, findings: [{ label: "Read", state: "observed" }] },
    { ...fixture, review: { ...fixture.review, metrics: [null] } },
    { ...fixture, review: { ...fixture.review, status: "draft" } },
    { ...base, relations: [{ field: "vendor", title: "Vendor", status: "available" }] },
    { ...base, creationDifferences: [{ field: "size", title: "Size", before: [], now: 1 }] },
    { ...base, output: 1n },
    { ...base, extra: cycle },
    { ...base, findings: new Array(1) },
    { ...base, output: { invalid: undefined } },
    { ...base, output: [NaN] },
    { ...base, output: cycle },
  ])
    expect(await invoke(value)).toEqual({ ok: false, error: "invalid_output" });
  expect(await invoke({ ...base, output: null, review: undefined })).toMatchObject({ ok: true });
  expect(await invoke({ ...base, output: [base, base] })).toMatchObject({ ok: true });
  expect(await invoke(base)).toMatchObject({ ok: true, report: base });
  expect(await invoke(fixture)).toMatchObject({ ok: true, report: fixture });
  expect(await invoke(null)).toEqual({ ok: false, error: "record_unavailable" });
  expect(await invoke({ hostError: "host_outcome_unverified" })).toEqual({
    ok: false,
    error: "host_outcome_unverified",
  });
});
