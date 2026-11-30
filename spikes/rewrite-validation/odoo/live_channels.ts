import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { installedHost } from "../../../v2/connectors/installed";
import { hostedHandler } from "../../../v2/hosted";
import { createIdentityStore } from "../../../v2/identity";
import { installedPack } from "../../../v2/installed";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";

const [idText, container, serve] = process.argv.slice(2);
const id = Number(idText);
assert(Number.isSafeInteger(id) && id > 0 && /^lk-live-[a-f0-9-]+-odoo$/.test(container ?? ""));
assert(container && process.env.DATABASE_URL);
const directory = await mkdtemp(join(tmpdir(), "linchkit-legacy-app-"));
const database = createDatabase(process.env.DATABASE_URL);
let handler: (request: Request) => Promise<Response> = async () =>
  new Response(null, { status: 503 });
const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) });
const client = new Client({ name: "legacy-acceptance", version: "1" });
const browser = await launchBrowser();
try {
  await migrateDatabase(database);
  const scaffold = Bun.spawn([process.execPath, "v2/scaffold.ts", directory, "host"], {
    stdout: "ignore",
  });
  assert.equal(await scaffold.exited, 0);
  const host = await installedHost();
  const pack = await installedPack(database, join(directory, "pack.ts"), host);
  handler = hostedHandler({
    database,
    host,
    pack,
    origin: web.url,
    revision: "live-proof",
  });
  const password = crypto.randomUUID();
  await createIdentityStore(database.orm).bootstrap({
    organization: "legacy",
    username: "operator",
    password,
    grants: ["read_category"],
  });
  const page = await browser.newPage();
  await page.goto(web.url.origin);
  await page.type("[name=organization]", "legacy");
  await page.type("[name=username]", "operator");
  await page.type("[name=password]", password);
  await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
  const token = await page.evaluate(async () => {
    const result = await fetch("/api/delegations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grants: ["read_category"], ttlSeconds: 300 }),
    });
    if (!result.ok) throw new Error(`Delegation failed: ${result.status}`);
    return (await result.json()).token as string;
  });
  const env = { LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: token };
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ["v2/mcp.ts"], env }),
  );
  assert.deepEqual(
    (await client.listTools()).tools.map((tool) => tool.name),
    ["read_category"],
  );
  await page.waitForSelector("input[name=id]");
  await page.type("input[name=id]", String(id));
  async function verify(expected: string) {
    const [reply] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/actions/read_category")),
      page.click("main form button"),
    ]);
    const browserResult = await reply.json();
    assert.deepEqual(browserResult.report.output, { id, label: expected });
    await page.waitForFunction(
      (text) =>
        [...document.querySelectorAll('[role="status"] dd')].some((e) => e.textContent === text),
      {},
      expected,
    );
    const cli = Bun.spawn([process.execPath, "v2/cli.ts", "read_category", "--id", String(id)], {
      env: { PATH: process.env.PATH, ...env },
      stdout: "pipe",
    });
    assert.deepEqual(await new Response(cli.stdout).json(), browserResult);
    assert.equal(await cli.exited, 0);
    const mcp = await client.callTool({ name: "read_category", arguments: { id } });
    assert.deepEqual(mcp.structuredContent, browserResult.report.output);
    console.log("PASS browser, CLI, MCP read Odoo", id, expected);
  }
  await verify("Pending review");
  const update = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      container,
      "/opt/ocb/odoo-bin",
      "shell",
      "--addons-path=/opt/ocb/addons,/opt/ocb/odoo/addons",
      "--data-dir=/var/lib/odoo",
      "--db_host=db",
      "--db_user=odoo",
      "--db_password=lk-local-only",
      "-d",
      "legacy",
      "--no-http",
      "--max-cron-threads=0",
      "--log-level=error",
    ],
    {
      stdin: new Blob([
        `env["res.partner.category"].browse(${id}).write({"name":"Reviewed"})\nenv.cr.commit()\n`,
      ]),
      stdout: "ignore",
    },
  );
  assert.equal(await update.exited, 0);
  await verify("Reviewed");
  await client.close();
  await browser.close();
  if (serve === "--serve") {
    console.log(
      JSON.stringify({
        url: web.url.origin,
        organization: "legacy",
        username: "operator",
        password,
        record: id,
        stop: `kill -TERM ${process.pid}`,
      }),
    );
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
  }
} finally {
  await Promise.allSettled([client.close(), browser.close(), web.stop(true), database.close()]);
  await rm(directory, { recursive: true, force: true });
}
