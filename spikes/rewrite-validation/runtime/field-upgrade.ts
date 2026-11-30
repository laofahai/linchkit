// From the repository root: bun spikes/rewrite-validation/runtime/field-upgrade.ts
import assert from "node:assert/strict";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { $ } from "bun";
import postgres from "postgres";
import type { Page } from "puppeteer-core";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";

await $`bun run v2:build-web`.quiet();
const directory = await mkdtemp(join(tmpdir(), "linchkit-upgrade-"));
const dbName = `linchkit-upgrade-${crypto.randomUUID()}`;
const browser = await launchBrowser();
const mcp = new Client({ name: "pack-upgrade-acceptance", version: "1" });
const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const origin = reserve.url.origin;
const port = String(reserve.port);
await reserve.stop(true);
let web: ReturnType<typeof Bun.spawn> | undefined;
async function stopWeb() {
  if (!web) return;
  web.kill("SIGTERM");
  await web.exited;
  web = undefined;
}

try {
  await $`bun run app:new ${directory} workflow`.quiet();
  await $`docker run --rm -d --name ${dbName} -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16.13-alpine`.quiet();
  const dbAddress = (await $`docker port ${dbName} 5432/tcp`.text()).trim();
  assert.match(dbAddress, /^127\.0\.0\.1:\d+$/);
  const pack = join(directory, "pack.ts");
  const env = {
    PATH: process.env.PATH,
    DATABASE_URL: `postgres://postgres@${dbAddress}/postgres`,
    LINCHKIT_PACK_MODULE: pack,
    LINCHKIT_PACK_HOT_RELOAD: "true",
    PORT: port,
    BIND_HOST: "127.0.0.1",
    PUBLIC_ORIGIN: origin,
  };
  const probe = postgres(env.DATABASE_URL, { connect_timeout: 1, max: 1 });
  try {
    for (let n = 0; ; n++) {
      try {
        await probe`select 1`;
        break;
      } catch (error) {
        if (n >= 80) throw error;
        await Bun.sleep(250);
      }
    }
  } finally {
    await probe.end();
  }
  await $`bun v2/storage/migrate.ts`.env(env).quiet();
  const password = crypto.randomUUID();
  const account = {
    organization: "field-proof",
    username: "operator",
    password,
    grants: ["read_material", "create_material", "submit_material", "approve_material"],
  };
  async function createUser(user: typeof account) {
    const bootstrap = Bun.spawn([process.execPath, "v2/admin.ts"], {
      env,
      stdin: new Blob([JSON.stringify(user)]),
      stdout: "ignore",
    });
    assert.equal(await bootstrap.exited, 0);
  }
  await createUser(account);
  web = Bun.spawn([process.execPath, "v2/web.ts"], { env, stdout: "ignore" });
  const webPid = web.pid;
  async function waitFor(check: () => Promise<boolean>, description: string) {
    for (let n = 0; n < 200; n++) {
      assert(web && web.exitCode === null, "Original Web process exited");
      if (await check()) return;
      await Bun.sleep(100);
    }
    throw new Error(`Timed out waiting for ${description}`);
  }
  const version = async () => {
    const response = await fetch(`${origin}/version`);
    assert(response.ok);
    return (await response.json()).version;
  };
  await waitFor(
    async () => (await fetch(`${origin}/readyz`).catch(() => null))?.ok === true,
    "Web readiness",
  );
  assert.equal(await version(), "1");
  const page = await browser.newPage();
  await page.goto(origin);
  for (const [field, value] of Object.entries(account).filter(([field]) => field !== "grants")) {
    await page.type(`[name="${field}"]`, String(value));
  }
  await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
  const token = await page.evaluate(async () => {
    const response = await fetch("/api/delegations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grants: ["create_material", "read_material"], ttlSeconds: 300 }),
    });
    if (!response.ok) throw new Error("Delegation failed");
    return (await response.json()).token as string;
  });
  const channelEnv = { LINCHKIT_URL: origin, LINCHKIT_TOKEN: token };
  const cli = async (...args: string[]) =>
    await $`bun v2/cli.ts ${args}`.env({ ...channelEnv, PATH: process.env.PATH }).text();
  let toolChanges = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    toolChanges++;
  });
  await mcp.connect(
    new StdioClientTransport({ command: process.execPath, args: ["v2/mcp.ts"], env: channelEnv }),
  );
  const old = JSON.parse(await cli("create_material", "--label", "旧单周转箱", "--quantity", "12"))
    .report.output;
  const before = (await mcp.listTools()).tools.find((tool) => tool.name === "create_material");
  assert(before);
  assert(!Object.hasOwn(before.inputSchema.properties ?? {}, "inspection_lot"));
  async function openCreate(tab: Page, title: string) {
    const handle = await tab
      .waitForFunction(
        (title) =>
          [...document.querySelectorAll("main button")].find(
            (button) => button.textContent?.trim() === title,
          ),
        {},
        title,
      )
      .catch(async (cause) => {
        const names = await tab.$$eval("main button", (buttons) =>
          buttons.map((button) => button.textContent?.trim()),
        );
        throw new Error(`Could not find ${title}. Buttons on ${tab.url()}: ${names.join(", ")}`, {
          cause,
        });
      });
    const button = handle.asElement();
    assert(button);
    await button.click();
    await tab.waitForSelector("[role=dialog] input[name=label]", { visible: true });
  }
  await page.goto(`${origin}/?list=read_material`);
  await openCreate(page, "创建物料");
  await page.type("[role=dialog] [name=label]", "未提交草稿");
  await page.type("[role=dialog] [name=quantity]", "4");
  const grantsPage = await browser.newPage();
  await grantsPage.goto(`${origin}/account`);
  await grantsPage.waitForSelector("input[value=create_material]");
  await page.bringToFront();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const initial = await Bun.file(pack).text();
  const attempted = join(directory, "invalid-candidate-attempted");
  const invalid = initial
    .replace(
      "export function createPack() {",
      `export async function createPack() { await Bun.write(${JSON.stringify(attempted)}, "evaluated");`,
    )
    .replace('version: "1"', 'version: ""');
  async function saveCandidate(source: string) {
    const staged = join(directory, "pack.ts.next");
    await Bun.write(staged, source);
    await rename(staged, pack);
  }
  await saveCandidate(invalid);
  await waitFor(() => Bun.file(attempted).exists(), "invalid candidate evaluation");
  assert.equal(await version(), "1");
  assert.deepEqual(JSON.parse(await cli("read_material", "--id", old.id)).report.output, old);
  const revised = initial
    .replace('version: "1"', 'version: "2"')
    .replace('title: "物料"', 'title: "物料记录"')
    .replace(
      "fields: {",
      'fields: {\n          inspection_lot: { type: "string", title: "质检批号" },',
    );
  assert.notEqual(initial, revised);
  await saveCandidate(revised);
  await waitFor(async () => (await version()) === "2", "live model version 2");
  await waitFor(async () => toolChanges > 0, "MCP tools/list_changed notification");
  await grantsPage.bringToFront();
  await grantsPage.waitForFunction(() =>
    [...document.querySelectorAll("legend")].some((element) => element.textContent === "物料记录"),
  );
  await grantsPage.close();
  await page.bringToFront();
  await page.waitForSelector("[role=dialog] [data-model-update-pending]");
  assert.equal(
    await page.$eval("[role=dialog] [name=label]", (el) => (el as HTMLInputElement).value),
    "未提交草稿",
  );
  const [stale] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/actions/create_material")),
    page.click("[role=dialog] button[type=submit]"),
  ]);
  assert.equal(stale.status(), 409);
  assert.equal((await stale.json()).error, "model_changed");
  assert.equal(
    await page.$eval("[role=dialog] [name=quantity]", (el) => (el as HTMLInputElement).value),
    "4",
  );
  await page.click("[role=dialog] button[data-slot=dialog-close]");
  await page.waitForFunction(() =>
    [...document.querySelectorAll("th")].some((th) => th.textContent === "质检批号"),
  );
  assert.equal(
    await page.evaluate(() => performance.timeOrigin),
    documentStart,
    "Workbench document was reloaded",
  );

  await openCreate(page, "创建物料记录");
  await page.waitForSelector("[role=dialog] input[name=inspection_lot]", { visible: true });
  await page.type("[role=dialog] [name=label]", "质检周转箱");
  await page.type("[role=dialog] [name=quantity]", "8");
  await page.type("[role=dialog] [name=inspection_lot]", "QC-028");
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/actions/create_material")),
    page.waitForNavigation(),
    page.click("[role=dialog] button[type=submit]"),
  ]);
  assert.equal(created.status(), 200);
  const freshId = new URL(page.url()).searchParams.get("id");
  assert(freshId);
  const fresh = JSON.parse(await cli("read_material", "--id", freshId)).report.output;
  assert.equal(fresh.inspection_lot, "QC-028");
  assert.equal(web.pid, webPid);
  assert.equal(web.exitCode, null);
  assert.match(await cli("create_material", "--help"), /--inspection_lot <质检批号>/);
  const after = (await mcp.listTools()).tools.find((tool) => tool.name === "create_material");
  assert(after);
  assert.equal(
    (after.inputSchema.properties?.inspection_lot as { title: string }).title,
    "质检批号",
  );
  for (const record of [old, fresh]) {
    await page.goto(`${origin}/?view=read_material&id=${record.id}`);
    await page.waitForFunction(
      (id) => document.querySelector("main [data-record-id] code")?.textContent === id,
      {},
      record.id,
    );
    const body = await page.$eval("main", (el) => el.innerText);
    assert(body.includes(record.label) && body.includes(String(record.quantity)));
    assert.equal(body.includes("QC-028"), record === fresh);
    assert.deepEqual(
      JSON.parse(await cli("read_material", "--id", record.id)).report.output,
      record,
    );
    assert.deepEqual(
      (await mcp.callTool({ name: "read_material", arguments: { id: record.id } }))
        .structuredContent,
      record,
    );
  }
  async function openRecordAction(tab: Page, action: string) {
    await tab.locator(`main button[data-action-name="${action}"]`).click();
    await tab.waitForSelector("[role=dialog] button[type=submit]", { visible: true });
  }
  async function transition(action: string, expected: string) {
    await page.bringToFront();
    await openRecordAction(page, action);
    const [response] = await Promise.all([
      page.waitForResponse((reply) => reply.url().endsWith(`/api/actions/${action}`)),
      page.click("[role=dialog] button[type=submit]"),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(
      JSON.parse(await cli("read_material", "--id", fresh.id)).report.output.status,
      expected,
    );
    await page.waitForFunction(() => !document.querySelector("[role=dialog]"));
  }
  await transition("submit_material", "pending");
  const competing = await browser.newPage();
  await competing.goto(page.url());
  await openRecordAction(competing, "approve_material");
  await transition("approve_material", "approved");
  await competing.bringToFront();
  const [conflict] = await Promise.all([
    competing.waitForResponse((reply) => reply.url().endsWith("/api/actions/approve_material")),
    competing.click("[role=dialog] button[type=submit]"),
  ]);
  assert.equal(conflict.status(), 409);
  await competing.waitForSelector("[role=dialog] [role=alert]");
  await competing.click("[role=dialog] button[data-slot=dialog-close]");
  await competing.waitForFunction(() =>
    document.querySelector("main article")?.textContent?.includes("已批准"),
  );
  await competing.close();
  await createUser({ ...account, username: "creator", grants: ["create_material"] });
  const creatorBrowser = await browser.createBrowserContext();
  const creatorPage = await creatorBrowser.newPage();
  try {
    await creatorPage.goto(`${origin}/?task=create_material`);
    await creatorPage.type("[name=organization]", account.organization);
    await creatorPage.type("[name=username]", "creator");
    await creatorPage.type("[name=password]", account.password);
    await Promise.all([
      creatorPage.waitForNavigation(),
      creatorPage.click("form button[type=submit]"),
    ]);
    await openCreate(creatorPage, "创建物料记录");
    assert.equal(new URL(creatorPage.url()).searchParams.get("task"), "create_material");
  } finally {
    await creatorBrowser.close();
  }
  console.log(
    JSON.stringify({
      field: "质检批号",
      toolChanges,
      newRecord: fresh,
      legacyRecord: old,
      verified: ["web", "cli", "mcp"],
      activation: "same Web process",
      webPid,
      workbenchNavigationRequired: false,
      invalidCandidate: "v1 remained usable",
      openDraft: "preserved; stale submission returned 409",
      workflow: "draft → pending → approved via React action forms",
      concurrentApproval: "conflict returns 409 and the competing tab updates",
      delegationCatalog: "refreshes when the model changes",
    }),
  );
} finally {
  await Promise.allSettled([mcp.close(), browser.close(), stopWeb()]);
  await $`docker rm -fv ${dbName}`.quiet().nothrow();
  await rm(directory, { recursive: true, force: true });
}
