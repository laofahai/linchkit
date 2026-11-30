import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { installedHost } from "../../../v2/connectors/installed";
import type { FlowReceipt } from "../../../v2/flows/types";
import { hostedHandler } from "../../../v2/hosted";
import { createIdentityStore } from "../../../v2/identity";
import { identityPrincipals } from "../../../v2/identity/schema";
import { installedPack } from "../../../v2/installed";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";

const serve = process.argv[2] === "--write-serve";
assert(process.env.LK_ARCHIVE_FIXTURE && process.env.DATABASE_URL);
const { ids, editorUid } = JSON.parse(process.env.LK_ARCHIVE_FIXTURE);
assert(Array.isArray(ids) && ids.length === 3 && ids.every(Number.isSafeInteger));
const [target, control, practice] = ids;
const database = createDatabase(process.env.DATABASE_URL);
const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const password = serve ? "LinchKit-local-archive" : crypto.randomUUID();
let handler: (request: Request) => Promise<Response> = async () =>
  new Response(null, { status: 503 });
const web = Bun.serve({
  hostname: "127.0.0.1",
  port: serve ? Number(process.env.LK_ARCHIVE_PORT ?? 3195) : 0,
  fetch: (r) => handler(r),
});
const browser = await launchBrowser();

// This reference read talks directly to Odoo using a separate read-only account.
// Include write_uid to check the identity recorded by the host itself.
async function hostRows() {
  const databaseName = process.env.LINCHKIT_ODOO_DATABASE;
  const key = process.env.LINCHKIT_ODOO_API_KEY;
  async function rpc(service: string, method: string, args: unknown[]) {
    const response = await fetch(new URL("/jsonrpc", process.env.LINCHKIT_ODOO_URL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "call",
        params: { service, method, args },
      }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, "Independent Odoo read failed");
    return body.result;
  }
  const uid = await rpc("common", "authenticate", [databaseName, "local_reader", key, {}]);
  assert(Number.isSafeInteger(uid) && uid > 0);
  return (await rpc("object", "execute_kw", [
    databaseName,
    uid,
    key,
    "res.partner.category",
    "read",
    [ids],
    { fields: ["name", "active", "write_uid"], load: null },
  ])) as { id: number; name: string; active: boolean; write_uid: number }[];
}

try {
  await migrateDatabase(database);
  const identity = createIdentityStore(database.orm);
  for (const username of ["reader", "editor"]) {
    assert(
      await identity.bootstrap({
        organization: "legacy",
        username,
        password,
        role: "member",
        grants: [
          "archive_category",
          "read_category",
          "create_archive_ticket",
          "read_archive_ticket",
          "prepare_archive_ticket",
          "finish_archive_ticket",
          "undo_archive_ticket",
          "start_flow_category_archive",
          "advance_flow_category_archive",
          "read_flow_category_archive",
        ],
      }),
    );
  }
  for (const user of await database.orm
    .select({ name: identityPrincipals.username, id: identityPrincipals.id })
    .from(identityPrincipals)) {
    process.env[`LK_ARCHIVE_${user.name.toUpperCase()}_ID`] = user.id;
  }
  const host = await installedHost({ LINCHKIT_HOST_MODULE: local("archive_provider.ts") });
  const pack = await installedPack(database, local("archive_pack.ts"), host);
  handler = hostedHandler({
    database,
    host,
    pack,
    origin: web.url,
    revision: "odoo-archive-acceptance",
  });

  const before = await hostRows();
  assert(before.length === 3 && before.every((r) => r.active));
  async function pageFor(username: string) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.goto(web.url.origin);
    await page.type("[name=organization]", "legacy");
    await page.type("[name=username]", username);
    await page.type("[name=password]", password);
    await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
    return page;
  }
  async function archive(username: string) {
    const page = await pageFor(username);
    await page.goto(`${web.url.origin}/?view=read_category&id=${target}`);
    const button = await page.waitForSelector('main section[aria-label="可执行操作"] button');
    assert.equal(await button?.evaluate((el) => el.textContent?.trim()), "归档客户分类");
    assert(button);
    const withoutKey = await page.evaluate(async (id) => {
      const response = await fetch("/api/actions/archive_category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      return { status: response.status, body: await response.json() };
    }, target);
    assert.deepEqual(withoutKey, { status: 400, body: { ok: false, error: "invalid_input" } });
    assert.deepEqual(await hostRows(), before, "Missing identifiers must leave the host unchanged");
    await button.click();
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/actions/archive_category")),
      page.locator("[role=dialog] button[type=submit]").click(),
    ]);
    const body = await response.json();
    if (body.ok) {
      const { request_key: key } = JSON.parse(response.request().postData() ?? "{}");
      assert.equal(typeof key, "string");
      const receipt = await page.evaluate(async (requestKey) => {
        const response = await fetch(
          `/api/host-attempts/archive_category/${encodeURIComponent(requestKey)}`,
        );
        return { status: response.status, body: await response.json() };
      }, key);
      assert.equal(receipt.status, 200);
      assert.equal(receipt.body.status, "verified");
      assert.equal(receipt.body.requestKey, key);
      await page.waitForFunction(() => {
        const main = document.querySelector("main");
        return (
          main?.textContent?.includes("是否启用否") &&
          main.textContent.includes("客户分类已归档") &&
          !Array.from(main.querySelectorAll("button")).some(
            (button) => button.textContent?.trim() === "归档客户分类",
          )
        );
      });
    }
    await page.close();
    return { status: response.status(), body };
  }
  const denied = await archive("reader");
  assert.equal(denied.body.error, "host_access_denied");
  assert.deepEqual(await hostRows(), before, "A denied host action must preserve all host rows");
  const allowed = await archive("editor");
  assert.equal(
    allowed.body.ok,
    true,
    JSON.stringify({ status: allowed.status, error: allowed.body.error }),
  );
  assert.deepEqual(allowed.body.report.output, { id: target, verified: true });
  const after = await hostRows();
  const changed = after.find((r) => r.id === target);
  assert(changed);
  assert.equal(changed.active, false);
  assert.equal(changed.write_uid, editorUid);
  for (const id of [control, practice])
    assert.deepEqual(
      after.find((r) => r.id === id),
      before.find((r) => r.id === id),
    );
  async function exerciseFlow(username: "editor" | "reader", category: number) {
    const page = await pageFor(username);
    const context = page.browserContext();
    const flowKey = crypto.randomUUID();
    try {
      async function action(name: string, input: Record<string, string | number>) {
        const reply = await page.evaluate(
          async ({ name, input }) => {
            const response = await fetch(`/api/actions/${name}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(input),
            });
            return { status: response.status, body: await response.json() };
          },
          { name, input },
        );
        assert.equal(reply.status, 200, `${name}: ${JSON.stringify(reply.body)}`);
        assert.equal(reply.body.ok, true);
        return reply.body.report;
      }
      const ticket = (
        await action("create_archive_ticket", { category_id: category, request_key: flowKey })
      ).record;
      assert.equal(typeof ticket, "string");
      const readTicket = async () => (await action("read_archive_ticket", { id: ticket })).output;
      const readFlow = async () =>
        (await action("read_flow_category_archive", { request_key: flowKey })).output;
      async function advance(expected: string) {
        const current = await readFlow();
        assert.equal(current.nextAction, expected);
        assert(Number.isInteger(current.revision));
        return (
          await action("advance_flow_category_archive", {
            request_key: flowKey,
            revision: current.revision,
          })
        ).output;
      }
      assert.equal((await readTicket()).status, "draft");
      const start = await action("start_flow_category_archive", {
        request_key: flowKey,
        ticket,
      });
      assert.equal(start.output.status, "ready");
      await advance("prepare_archive_ticket");
      assert.equal((await readTicket()).status, "prepared");
      const prior = await hostRows();
      const archive = await advance("archive_category");
      const receipt = (archive.receipts as FlowReceipt[]).find(
        (r) => r.action === "archive_category",
      );
      assert(receipt?.hostRequestKey);
      const permitted = username === "editor";
      assert.equal(receipt.status, permitted ? "applied" : "rejected");
      if (!permitted) assert.equal(receipt.error, "host_access_denied");
      assert.deepEqual(
        await hostRows(),
        prior.map((row) =>
          permitted && row.id === category ? { ...row, active: false, write_uid: editorUid } : row,
        ),
      );
      assert.equal((await readTicket()).status, "prepared");
      assert.equal(archive.status, permitted ? "ready" : "compensating");
      const result = await advance(permitted ? "finish_archive_ticket" : "undo_archive_ticket");
      assert.equal(result.status, permitted ? "completed" : "compensated");
      const finalTicket = await readTicket();
      assert.equal(finalTicket.status, permitted ? "finished" : "reverted");
      assert.deepEqual(await readFlow(), result);
      return {
        requestKey: flowKey,
        status: result.status,
        ticket: finalTicket.status,
        category,
        host: receipt.status,
        error: receipt.error,
      };
    } finally {
      await context.close();
    }
  }
  const completed = await exerciseFlow("editor", practice);
  const compensated = await exerciseFlow("reader", control);
  assert.deepEqual(
    (await hostRows()).find((r) => r.id === control),
    before.find((r) => r.id === control),
  );
  const detail = `${web.url.origin}/?view=read_category&id=${target}`;
  const page = await pageFor("editor");
  await page.goto(detail);
  await page.waitForFunction(() =>
    document.querySelector("main")?.textContent?.includes("是否启用否"),
  );
  console.log(
    JSON.stringify({
      detail,
      organization: "legacy",
      account: "editor",
      accessDenied: denied.body.error,
      verified: allowed.body.report.output,
      target: changed.name,
      hostActive: changed.active,
      hostWriter: "local_editor",
      completed,
      compensated,
      control,
      practice,
    }),
  );
  await browser.close();
  if (serve) {
    console.log(`Local test password: ${password}. Stop: kill -TERM ${process.pid}`);
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
  }
} finally {
  await Promise.allSettled([browser.close(), web.stop(true), database.close()]);
}
