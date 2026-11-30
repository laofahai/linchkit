import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Page } from "puppeteer-core";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { odooReader } from "../../../v2/connectors/odoo";
import { hostedHandler } from "../../../v2/hosted";
import { createIdentityStore } from "../../../v2/identity";
import { identityPrincipals } from "../../../v2/identity/schema";
import { installedPack } from "../../../v2/installed";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing local test setting ${name}`);
  return value;
}

const [mode, container] = process.argv.slice(2);
assert(container && /^lk-live-[a-f0-9-]+-odoo$/.test(container));
const serve = mode === "--receiving-serve";
const [restricted, regular, regional] = JSON.parse(
  process.env.LK_RECEIVING_IDS ?? "[]",
) as number[];
assert([restricted, regular, regional].every((id) => Number.isSafeInteger(id) && id > 0));
const password = serve ? "LinchKit-local-receiving" : crypto.randomUUID();
const directory = await mkdtemp(join(tmpdir(), "linchkit-receiving-"));
const database = createDatabase(setting("DATABASE_URL"));
const browser = await launchBrowser();
const mcp = new Client({ name: "receiving-acceptance", version: "1" });
let handler: (req: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
const web = Bun.serve({
  hostname: "127.0.0.1",
  port: serve ? Number(process.env.LK_RECEIVING_PORT ?? 3196) : 0,
  fetch: (r) => handler(r),
});

async function pageFor(username: string) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.goto(web.url.origin);
  await page.type("[name=organization]", "warehouse");
  await page.type("[name=username]", username);
  await page.type("[name=password]", password);
  await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
  return page;
}

async function action(page: Page, name: string, input: Record<string, unknown>) {
  return page.evaluate(
    async ({ name, input }) => {
      const response = await fetch(`/api/actions/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return await response.json();
    },
    { name, input },
  );
}

async function create(page: Page, label: string, quantity: number, category_id: number) {
  const answer = await action(page, "create_receiving_request", {
    label,
    quantity,
    category_id,
    request_key: crypto.randomUUID(),
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.report.output.id as string;
}

try {
  await migrateDatabase(database);
  const scaffold = Bun.spawn([process.execPath, "v2/scaffold.ts", directory, "receiving"], {
    stdout: "ignore",
  });
  assert.equal(await scaffold.exited, 0);
  const identity = createIdentityStore(database.orm);
  const read = ["read_receiving_request", "read_category"];
  const grants = {
    warehouse: [
      ...read,
      "create_receiving_request",
      "submit_receiving_request",
      "resubmit_receiving_request",
      "amend_receiving_request",
    ],
    supervisor: [...read, "approve_receiving_request", "reject_receiving_request", "investigate"],
  };
  for (const [username, permissions] of Object.entries(grants)) {
    await identity.bootstrap({
      organization: "warehouse",
      role: "member",
      username,
      password,
      grants: permissions,
    });
  }
  const principals = await database.orm
    .select({ username: identityPrincipals.username, id: identityPrincipals.id })
    .from(identityPrincipals);
  const keys = new Map(
    principals.map((p) => [
      p.id,
      {
        username: p.username,
        apiKey:
          p.username === "warehouse"
            ? setting("LINCHKIT_ODOO_API_KEY")
            : setting("LK_RECEIVING_REVIEWER_KEY"),
      },
    ]),
  );
  const host = {
    scope: "warehouse",
    reader: odooReader({
      url: setting("LINCHKIT_ODOO_URL"),
      database: "legacy",
      model: "res.partner.category",
      allowedFields: ["name"],
      username: "warehouse",
      apiKey: setting("LINCHKIT_ODOO_API_KEY"),
      credentials: (actor) =>
        actor.scope === "warehouse" ? keys.get(actor.principalId) : undefined,
    }),
  };
  const pack = await installedPack(database, join(directory, "pack.ts"), host);
  handler = hostedHandler({
    database,
    host,
    pack,
    origin: web.url,
    revision: "receiving-local",
  });
  const operator = await pageFor("warehouse");
  const supervisor = await pageFor("supervisor");
  const token = await operator.evaluate(
    async (grants) => {
      const response = await fetch("/api/delegations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grants, ttlSeconds: 600 }),
      });
      if (!response.ok) throw new Error("Could not create local delegation");
      return (await response.json()).token as string;
    },
    [...read, "submit_receiving_request"],
  );
  const env = { LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: token };
  await mcp.connect(
    new StdioClientTransport({ command: process.execPath, args: ["v2/mcp.ts"], env }),
  );

  const catalogUri = "linchkit://app/catalog";
  const resources = await mcp.listResources();
  assert(resources.resources.some((resource) => resource.uri === catalogUri));
  const catalog = await mcp.readResource({ uri: catalogUri });
  const catalogText = catalog.contents[0]?.text;
  assert.equal(typeof catalogText, "string");
  const visibleTools = JSON.parse(String(catalogText)).entities.flatMap(
    (entity: { tools: string[] }) => entity.tools,
  );
  assert(visibleTools.includes("submit_receiving_request"));
  assert(!visibleTools.includes("approve_receiving_request"));

  async function cli(name: string, id: string, stdin = false) {
    const args = stdin ? ["--stdin", name] : [name, "--id", id];
    const proc = Bun.spawn([process.execPath, "v2/cli.ts", ...args], {
      stdin: stdin ? new Blob([JSON.stringify({ id })]) : "ignore",
      env: { ...env, PATH: process.env.PATH },
      stdout: "pipe",
    });
    const body = await new Response(proc.stdout).json();
    assert.equal(await proc.exited, 0, JSON.stringify(body));
    return body;
  }
  const dialog = "[role=dialog]";
  await operator.locator("main > header button").click();
  await operator.locator(`${dialog} input[name=label]`).fill("冷链保温箱");
  await operator.locator(`${dialog} input[name=quantity]`).fill("48");
  await operator.locator(`${dialog} input[type=search]`).fill("进口");
  await operator.waitForFunction(() => {
    const choices = [...document.querySelectorAll("[role=dialog] select[name=category_id] option")];
    return choices.length === 2 && choices.some((o) => o.textContent === "进口供应商");
  });
  await operator.select(`${dialog} select[name=category_id]`, String(restricted));
  await Promise.all([
    operator.waitForNavigation(),
    operator.locator(`${dialog} button[type=submit]`).click(),
  ]);
  const shipped = new URL(operator.url()).searchParams.get("id");
  assert(shipped);
  const detail = (id: string) => `${web.url.origin}/?view=read_receiving_request&id=${id}`;
  assert.equal(
    (await cli("submit_receiving_request", shipped, true)).report.output.status,
    "pending",
  );
  assert.equal((await action(operator, "approve_receiving_request", { id: shipped })).ok, false);
  await supervisor.goto(detail(shipped));
  await supervisor.waitForFunction(() =>
    [...document.querySelectorAll("button")].some((b) => b.textContent === "批准入库"),
  );
  await supervisor.evaluate(() =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "批准入库")?.click(),
  );
  const [approval] = await Promise.all([
    supervisor.waitForResponse((r) => r.url().endsWith("/api/actions/approve_receiving_request")),
    supervisor.locator(`${dialog} button[type=submit]`).click(),
  ]);
  assert.equal((await approval.json()).report.output.status, "approved");

  async function verifyAll(available: boolean) {
    const expected = available ? "available" : "unavailable";
    const body = await action(operator, "read_receiving_request", { id: shipped });
    assert.equal(body.report.output.status, "approved");
    assert.equal(body.report.relations[0].status, expected, JSON.stringify(body));
    assert.deepEqual(await cli("read_receiving_request", shipped), body);
    const result = await mcp.callTool({
      name: "read_receiving_request",
      arguments: { id: shipped },
    });
    assert.deepEqual(result.structuredContent, body.report.output);
    assert.equal(body.report.output.category_id_label, available ? "进口供应商" : undefined);
    assert.equal(body.report.output.category_id, available ? restricted : undefined);
    await operator.goto(detail(shipped));
    await operator.waitForFunction(() =>
      document.querySelector("main")?.textContent?.includes("冷链保温箱"),
    );
    const text = await operator.$eval("main", (el) => el.textContent);
    assert.equal(text?.includes("进口供应商"), available);
    return expected;
  }
  await verifyAll(true);
  const amended = await create(operator, "保温周转袋", 20, regular);
  await cli("submit_receiving_request", amended);
  const initialReview = await action(supervisor, "read_receiving_request", { id: amended });
  const rejected = await action(supervisor, "reject_receiving_request", {
    id: amended,
    revision: initialReview.report.output.revision,
  });
  assert.equal(rejected.report.output.status, "rejected");
  await operator.goto(detail(amended));
  await operator.waitForFunction(() =>
    [...document.querySelectorAll("main button")].some((b) => b.textContent === "修改申请"),
  );
  await operator.evaluate(() =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "修改申请")?.click(),
  );
  await operator.locator(`${dialog} input[name=quantity]`).fill("24");
  const [amendment] = await Promise.all([
    operator.waitForResponse((r) => r.url().endsWith("/api/actions/amend_receiving_request")),
    operator.locator(`${dialog} button[type=submit]`).click(),
  ]);
  assert.equal(amendment.status(), 200);
  const changed = await action(operator, "read_receiving_request", { id: amended });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(changed.report.output.quantity, 24);
  assert.equal(
    (await action(operator, "resubmit_receiving_request", { id: amended })).report.output.status,
    "pending",
  );
  const amendedReview = await action(supervisor, "read_receiving_request", { id: amended });
  assert.equal(
    (
      await action(supervisor, "approve_receiving_request", {
        id: amended,
        revision: amendedReview.report.output.revision,
      })
    ).report.output.status,
    "approved",
  );
  const pending = await create(operator, "可折叠周转筐", 120, regular);
  await cli("submit_receiving_request", pending);
  await create(operator, "防潮托盘", 24, regional);
  const revoke = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      container,
      "/usr/bin/odoo",
      "shell",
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
        `model = env["ir.model"]._get("res.partner.category")
warehouse = env["res.users"].search([("login","=","warehouse")]); warehouse.ensure_one()
supervisor = env["res.users"].search([("login","=","supervisor")]); supervisor.ensure_one()
domain = "[('id', '!=', ${restricted})] if user.id == %d else []" % warehouse.id
env["ir.rule"].create({"name":"Restrict imported suppliers for receiving operator","model_id":model.id,"domain_force":domain})
tags = env["res.partner.category"]
assert not tags.with_user(warehouse).search([("id","=",${restricted})])
assert tags.with_user(warehouse).search([("id","=",${regular})])
assert tags.with_user(supervisor).search([("id","=",${restricted})])
env.cr.commit()
env.registry.signal_changes()
`,
      ]),
      stdout: "ignore",
    },
  );
  assert.equal(await revoke.exited, 0);
  await verifyAll(false);
  assert.equal(
    (await action(supervisor, "read_receiving_request", { id: shipped })).report.output
      .category_id_label,
    "进口供应商",
  );
  const hiddenOptions = await operator.evaluate(async () => {
    const response = await fetch(
      `/api/relations/create_receiving_request/category_id?q=${encodeURIComponent("进口")}`,
    );
    return await response.json();
  });
  assert.deepEqual(hiddenOptions.options, []);
  const forbidden = await action(operator, "create_receiving_request", {
    request_key: crypto.randomUUID(),
    label: "撤权后测试",
    quantity: 1,
    category_id: restricted,
  });
  assert.equal(forbidden.ok, false);
  console.log(
    JSON.stringify({
      url: web.url.origin,
      pending: detail(pending),
      approved: detail(shipped),
      amended: detail(amended),
      regular,
      regional,
      results: [
        "web-cli-mcp-match",
        "odoo-rule-revoked",
        "supervisor-still-authorized",
        "native-approval-retained",
      ],
    }),
  );
  if (serve && process.env.LK_RECEIVING_REVIEW === "true") {
    const review = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "live_receiving_review.ts"),
        "--synthetic-receiving",
      ],
      {
        env: { ...process.env, LINCHKIT_URL: web.url.origin },
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    assert.equal(await review.exited, 0, "Receiving review failed");
  }
  await mcp.close();
  await browser.close();
  if (serve)
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
} finally {
  await Promise.allSettled([mcp.close(), browser.close(), web.stop(true), database.close()]);
  await rm(directory, { recursive: true, force: true });
}
