import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { webHandler } from "./adapters/http";
import { channelClient } from "./channel-client";
import { createRuntime } from "./core";
import { demoActor, demoPack } from "./demo";
import { saveReviewOperations } from "./packs/save-review";

test("remote callers retain host verification failures without retrying the write", async () => {
  let reply = Response.json({ ok: false, error: "host_outcome_unverified" }, { status: 502 });
  let requests = 0;
  const web = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return reply;
    },
  });
  const client = channelClient({ LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: "local-test" });
  try {
    expect(await client.invoke("archive_category", { id: 1 })).toEqual({
      ok: false,
      error: "host_outcome_unverified",
    });
    expect(requests).toBe(1);
    reply = Response.json({ ok: false, error: "host_access_denied" }, { status: 403 });
    expect(await client.invoke("archive_category", { id: 1 })).toEqual({
      ok: false,
      error: "host_access_denied",
    });
    reply = new Response(null, { status: 403 });
    await expect(client.invoke("archive_category", { id: 1 })).rejects.toThrow("credential");
    for (const status of [200, 502]) {
      reply = new Response("{", { status });
      await expect(client.invoke("archive_category", { id: 1 })).rejects.toThrow(
        "Check the record before retrying",
      );
    }
    expect(requests).toBe(5);
  } finally {
    await web.stop(true);
  }
});

test("all entry points discover the same actions and share a reviewed change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linchkit-trial-"));
  const env = { ...process.env, LINCHKIT_TRIAL_DIR: dir };
  const transport = demoPack.operations.find(
    (operation) => operation.name === "check_dispatch_readiness",
  );
  if (!transport) throw new Error("Missing dispatch readiness action");
  const local = createRuntime(
    { ...demoPack, operations: [transport, ...saveReviewOperations(dir)] },
    demoActor,
  );
  const web = webHandler(local);
  const http = async (action: string, args: object) => {
    const response = await web(
      new Request("http://localhost/api/actions/" + action, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      }),
    );
    return { code: response.status, body: await response.json() };
  };
  async function cli(...args: string[]) {
    const process = Bun.spawn(
      ["bun", "--no-env-file", Bun.fileURLToPath(new URL("./cli.ts", import.meta.url)), ...args],
      { env, stdout: "pipe" },
    );
    const body = await new Response(process.stdout).json();
    return { code: await process.exited, body };
  }
  const client = new Client({ name: "comparison", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", Bun.fileURLToPath(new URL("./mcp.ts", import.meta.url))],
        env: { LINCHKIT_TRIAL_DIR: dir },
      }),
    );
    const catalog = (await client.listTools()).tools;
    expect((await cli("list")).body.operations).toEqual(catalog);
    expect(
      (await (await web(new Request("http://localhost/api/model"))).json()).operations,
    ).toEqual(catalog);
    for (const id of ["DEMO-001", "DEMO-002", "DEMO-003", "unknown"]) {
      const { code, body } = await cli("check_dispatch_readiness", "--shipment", id);
      expect(code).toBe(body.ok ? 0 : 1);
      expect((await http("check_dispatch_readiness", { shipment: id })).body).toEqual(body);
      const m = await client.callTool({
        name: "check_dispatch_readiness",
        arguments: { shipment: id },
      });
      expect(JSON.parse((m.content as { text: string }[])[0]?.text ?? "null")).toEqual(body);
    }
    const input = { observation: "OBS-001" };
    const before = (await http("review_save_observation", input)).body;
    expect(before.report.summary).toContain("待审");
    const proposal = { proposal: "SAVE-001-v1" };
    const approved = await cli("approve_save_review", "--proposal", proposal.proposal);
    expect(approved.body.report.summary).toContain("v2 已生效");
    const after = await client.callTool({ name: "review_save_observation", arguments: input });
    expect(JSON.parse((after.content as { text: string }[])[0]?.text ?? "null")).toEqual(
      approved.body,
    );
    expect((await http("review_save_observation", input)).body.report.findings.length).toBe(
      before.report.findings.length + 1,
    );
    expect((await http("approve_save_review", proposal)).body).toEqual(approved.body);
    expect((await http("reject_save_review", proposal)).code).toBe(409);
    const denied = await web(
      new Request("http://localhost/api/actions/approve_save_review", {
        method: "POST",
        headers: { origin: "http://elsewhere.test", "content-type": "application/json" },
        body: JSON.stringify(proposal),
      }),
    );
    expect(denied.status).toBe(403);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
