import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function cli(args: string[], input = "", env: Record<string, string> = {}) {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      Bun.fileURLToPath(new URL("./cli.ts", import.meta.url)),
      ...args,
    ],
    {
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, LINCHKIT_URL: "", LINCHKIT_TOKEN: "", ...env },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("help shows the active catalog and action input contract", async () => {
  const catalog = await cli(["--help"]);
  expect(catalog.code).toBe(0);
  expect(catalog.stdout).toContain("本地示例");
  expect(catalog.stdout).toContain("check_dispatch_readiness");
  const detail = await cli(["check_dispatch_readiness", "--help"]);
  expect(detail.code).toBe(0);
  expect(detail.stdout).toContain("--shipment <");
  expect(detail.stdout).toContain("必填");
});

test("stdin invocation returns the same envelope as field flags", async () => {
  const name = "check_dispatch_readiness";
  const direct = await cli([name, "--shipment", "DEMO-001"]);
  const piped = await cli(["--stdin", name], '{"shipment":"DEMO-001"}');
  expect(piped.code).toBe(0);
  expect(JSON.parse(piped.stdout)).toEqual(JSON.parse(direct.stdout));
  const report = await cli(["--text", name, "--shipment", "DEMO-001"]);
  expect(report.code).toBe(0);
  expect(report.stdout).toContain(JSON.parse(direct.stdout).report.summary);
  expect(report.stdout).toContain("DEMO-001");
  for (const malformed of ["null", "[]", "broken"]) {
    const result = await cli(["--stdin", name], malformed);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("JSON 对象");
  }
});

test("setup remains available offline and schema discovery is machine-readable", async () => {
  const env = { LINCHKIT_URL: "https://invalid.example", LINCHKIT_TOKEN: "" };
  const setup = await cli(["--setup"], "", env);
  expect(setup.code).toBe(0);
  expect(setup.stdout).toContain("/account");
  expect(setup.stdout).toContain("LINCHKIT_TOKEN");
  expect(setup.stdout).toContain("read -rs");
  const broken = await cli(["list"], "", env);
  expect(broken.code).toBe(1);
  expect(broken.stderr).toContain("--setup");
  const op = "check_dispatch_readiness";
  const schema = await cli(["--schema", op]);
  expect(schema.code).toBe(0);
  expect(JSON.parse(schema.stdout)).toMatchObject({
    name: op,
    inputSchema: { required: ["shipment"] },
  });
  const typo = await cli(["--schema", "does_not_exist"]);
  expect(typo.code).toBe(1);
  expect(JSON.parse(typo.stdout)).toEqual({ ok: false, error: "operation_unavailable" });
  expect((await cli(["--schema"])).code).toBe(2);
});

test("CLI validates the current authorized model before sending any mutation", async () => {
  const delegatedToken = "test-cli-delegation";
  const received: unknown[] = [];
  const generation = crypto.randomUUID();
  const operation = {
    name: "accept_count",
    title: "验收数量",
    description: "验收",
    inputSchema: {
      type: "object",
      properties: { quantity: { type: "integer", minimum: 1, title: "数量" } },
      additionalProperties: false,
      required: ["quantity"],
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${delegatedToken}`)
        return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      if (path === "/api/model")
        return Response.json({
          name: "Warehouse",
          version: "3",
          generation,
          operations: [operation],
        });
      if (request.method === "POST" && path === "/api/actions/accept_count") {
        received.push({
          input: await request.json(),
          generation: request.headers.get("X-LinchKit-Generation"),
        });
        return Response.json({
          ok: true,
          report: { record: "id", summary: "已验收", findings: [] },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const env = { LINCHKIT_URL: server.url.origin, LINCHKIT_TOKEN: delegatedToken };
    const wrong = await cli(["--stdin", "accept_count"], '{"quanity":7}', env);
    expect(wrong.code).toBe(1);
    expect(JSON.parse(wrong.stdout)).toEqual({ ok: false, error: "invalid_input" });
    expect(wrong.stderr).toContain("quantity");
    expect(wrong.stderr).toContain("quanity");
    const invalid = await cli(["accept_count", "--quantity", "0"], "", env);
    expect(invalid.stderr).toContain("最小值 1");
    expect(received).toEqual([]);
    const success = await cli(["accept_count", "--quantity", "7"], "", env);
    expect(success.code).toBe(0);
    expect(received).toEqual([{ input: { quantity: 7 }, generation }]);
  } finally {
    server.stop(true);
  }
});

test("receipt lookup only reads the current credential's request and never dispatches an action", async () => {
  const seen: string[] = [];
  const receipt = {
    operation: "confirm_arrival",
    requestKey: "receive_12",
    status: "unverified",
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:01:00Z",
    error: "host_outcome_unverified",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push(`${request.method} ${path}`);
      if (request.headers.get("authorization") !== "Bearer cli-test-key")
        return new Response(null, { status: 401 });
      return path === "/api/host-attempts/confirm_arrival/receive_12"
        ? Response.json(receipt)
        : new Response(null, { status: 404 });
    },
  });
  try {
    const env = { LINCHKIT_URL: server.url.origin, LINCHKIT_TOKEN: "cli-test-key" };
    const found = await cli(["--receipt", receipt.operation, receipt.requestKey], "", env);
    expect(found.code).toBe(0);
    expect(JSON.parse(found.stdout)).toEqual(receipt);
    expect(found.stderr).toContain("核对");
    const missing = await cli(["--receipt", receipt.operation, "missing"], "", env);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual({ ok: false, error: "receipt_unavailable" });
    for (const args of [["--receipt"], ["--receipt", receipt.operation, "bad/key"]]) {
      const invalid = await cli(args, "", env);
      expect(invalid.code).toBe(2);
      expect(invalid.stdout).toBe("");
    }
    expect((await cli(["--receipt", receipt.operation, receipt.requestKey])).code).toBe(1);
    expect(seen).toEqual([
      "GET /api/host-attempts/confirm_arrival/receive_12",
      "GET /api/host-attempts/confirm_arrival/missing",
    ]);
  } finally {
    server.stop(true);
  }
});

test("packaged CLI runs outside the repository with no Bun on PATH and calls the selected service", async () => {
  const stage = await mkdtemp(join(tmpdir(), "lk-standalone-"));
  const binary = join(stage, process.platform === "win32" ? "linchkit.exe" : "linchkit");
  const token = crypto.randomUUID();
  const received: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("Authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      const name = "confirm_arrival";
      if (request.method === "GET" && path === "/api/host-attempts/confirm_arrival/r1")
        return Response.json({
          operation: name,
          requestKey: "r1",
          status: "verified",
          startedAt: "2026-01-01T00:00:00Z",
          finishedAt: "2026-01-01T00:00:01Z",
        });
      if (path === "/api/model")
        return Response.json({
          name: "Transport",
          version: "2",
          operations: [
            {
              name,
              title: "确认到达",
              inputSchema: {
                type: "object",
                properties: { trip: { type: "string", title: "车次" } },
                required: ["trip"],
                additionalProperties: false,
              },
            },
          ],
        });
      if (request.method === "POST" && path === `/api/actions/${name}`) {
        received.push({
          input: await request.json(),
          version: request.headers.get("X-LinchKit-Model-Version"),
        });
        return Response.json({
          ok: true,
          report: { record: "T-2", summary: "到达已确认", findings: [] },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  async function run(args: string[], env: Record<string, string> = {}) {
    const proc = Bun.spawn([binary, ...args], {
      cwd: stage,
      env: { PATH: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }
  try {
    const build = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        new URL("./build-cli.ts", import.meta.url).pathname,
        binary,
      ],
      { cwd: stage, stdout: "ignore", stderr: "inherit" },
    );
    expect(await build.exited).toBe(0);
    const setup = await run(["--setup"]);
    expect(setup.code).toBe(0);
    expect(setup.stdout).toContain("./linchkit --help");
    expect(setup.stdout).not.toContain("bun v2/cli.ts");
    // Running the portable file from an arbitrary directory must never silently
    // adopt service credentials or settings from that directory.
    await Bun.write(join(stage, ".env"), "LINCHKIT_URL=https://unexpected.example\n");
    const preview = await run(["--help"]);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain("本地示例");
    const env = { LINCHKIT_URL: server.url.origin, LINCHKIT_TOKEN: token };
    const catalog = await run(["list"], env);
    expect(JSON.parse(catalog.stdout).name).toBe("Transport");
    const result = await run(["confirm_arrival", "--trip", "T-2"], env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).report.record).toBe("T-2");
    const receipt = await run(["--receipt", "confirm_arrival", "r1"], env);
    expect(receipt.code).toBe(0);
    expect(JSON.parse(receipt.stdout).status).toBe("verified");
    expect(received).toEqual([{ input: { trip: "T-2" }, version: "2" }]);
    expect(result.stdout + result.stderr).not.toContain(token);
  } finally {
    server.stop(true);
    await rm(stage, { recursive: true, force: true });
  }
}, 30000);
