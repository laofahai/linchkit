// Build with bun run v2:build-web before running this browser regression.
import assert from "node:assert/strict";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { workspaceAsset, workspacePage } from "../../../v2/web-routing";

const entity = { name: "order", title: "订单", source: "native", stateField: "status" };
const reader = {
  name: "read_order",
  title: "查看订单",
  annotations: { readOnlyHint: true },
  _meta: { "linchkit/entity": { ...entity, role: "read" } },
  outputSchema: {
    required: ["id", "name", "status"],
    properties: {
      id: { type: "string", title: "编号" },
      name: { type: "string", title: "订单名称" },
      status: {
        type: "string",
        title: "状态",
        "x-value-labels": { draft: "草稿", waiting: "待确认", done: "已确认" },
      },
    },
  },
};
const transition = {
  name: "confirm_order",
  title: "确认订单",
  description: "确认这份订单。",
  inputSchema: { properties: { id: { type: "string", title: "编号" } }, required: ["id"] },
  _meta: { "linchkit/entity": { ...entity, role: "transition", from: "waiting", to: "done" } },
};
const submit = {
  ...transition,
  name: "submit_order",
  title: "提交订单",
  _meta: { "linchkit/entity": { ...entity, role: "transition", from: "draft", to: "waiting" } },
};
const standalone = ["calculate_total", "send_notice"].map((name, index) => ({
  name,
  title: index === 0 ? "计算金额" : "发送通知",
  inputSchema: { properties: {}, required: [] },
  outputSchema: {
    properties:
      index === 0
        ? { total: { type: "number", title: "总金额" } }
        : { sent: { type: "boolean", title: "已发送" } },
    required: index === 0 ? ["total"] : ["sent"],
  },
}));
const order = { id: "a", name: "上海订单", status: "waiting" };
let canConfirm = true;
let canSubmit = true;
let mutationCount = 0;
const web = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const generation = canConfirm ? "initial" : canSubmit ? "updated" : "read-only";
    switch (pathname) {
      case "/api/session":
        return Response.json({
          organization: "workspace",
          principalId: "operator",
          role: "member",
          delegableActions: [],
          canInvestigate: true,
        });
      case "/api/model":
        return Response.json({
          name: "订单协作",
          operations: [
            reader,
            ...(canSubmit ? [submit] : []),
            ...(canConfirm ? [transition] : []),
            ...standalone,
          ],
          version: "1",
          generation,
        });
      case "/api/model/version":
        return Response.json({ version: "1", generation });
      case "/api/reminders":
        return Response.json({ reminders: [] });
      case "/api/jobs":
        return Response.json([]);
      case "/api/collections/read_order": {
        const state = searchParams.get("state") ?? "";
        return Response.json({
          records: state && state !== order.status ? [] : [order],
          nextCursor: null,
        });
      }
      case "/api/views/read_order":
        return Response.json({
          ok: true,
          report: { record: order.id, output: order, findings: [] },
        });
      case "/api/actions/confirm_order":
        assert.equal(request.method, "POST");
        assert.equal(request.headers.get("X-LinchKit-Generation"), "initial");
        mutationCount++;
        order.status = "done";
        return Response.json({
          ok: true,
          report: { record: order.id, summary: "订单已确认", output: order, findings: [] },
        });
    }
    if (pathname.startsWith("/ui/assets/")) return workspaceAsset(pathname);
    if (pathname === "/" || pathname === "/definition") return workspacePage();
    return new Response(null, { status: 404 });
  },
});

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(web.url.origin);
  await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "订单协作");
  const queue = '[aria-label="待处理事项"]';
  const waiting = `${queue} [role=tab][data-state=active]`;
  const openRecord = `${queue} [role=tabpanel] a[href*="view=read_order"]`;
  const taskAction = await page.waitForSelector(openRecord, { visible: true });
  assert(taskAction);
  const review = await page.waitForSelector('[aria-labelledby="work-review-heading"]');
  assert(review);
  const queueBounds = await page.$eval(queue, (node) => node.getBoundingClientRect().toJSON());
  const reviewBounds = await review.boundingBox();
  assert(reviewBounds && reviewBounds.y >= queueBounds.bottom, "Work queue precedes review");
  assert.match(await page.$eval(waiting, (element) => element.textContent ?? ""), /待确认/);
  assert.equal(await page.$("main table"), null);
  assert.equal(await taskAction.evaluate((node) => node.textContent?.trim()), "查看并处理");
  assert.equal(
    await taskAction.evaluate((node) => node.getAttribute("aria-label")),
    "查看并处理订单：上海订单",
  );
  await page.click(openRecord);
  assert.equal(new URL(page.url()).searchParams.get("state"), "waiting");
  const confirmOrder = 'main button[data-action-name="confirm_order"]';
  await page.waitForSelector(confirmOrder);
  await page.click(confirmOrder);
  await page.waitForSelector("[role=dialog] button[type=submit]");
  await page.click("[role=dialog] button[type=submit]");
  await page.waitForFunction(() => document.querySelector("main")?.textContent?.includes("已确认"));
  await page.waitForSelector("[role=dialog]", { hidden: true });
  assert.equal(mutationCount, 1);
  await page.click('main a[href*="list=read_order"][href*="state=waiting"]');
  await page.waitForFunction(() =>
    document.querySelector("main")?.textContent?.includes("暂无记录"),
  );
  assert.equal(new URL(page.url()).searchParams.get("state"), "waiting");
  await page.goBack();
  assert.equal(new URL(page.url()).searchParams.get("id"), "a");
  await page.goto(web.url.origin);
  await page.waitForSelector(waiting);
  canConfirm = false;
  await page.waitForFunction(
    () =>
      ![...document.querySelectorAll("[role=tab]")].some((el) =>
        el.textContent?.includes("待确认"),
      ),
  );

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.reload();
  await page.waitForSelector(queue);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const sidebarToggle = 'button[aria-label="业务导航"]';
  await page.focus(sidebarToggle);
  await page.keyboard.press("Enter");
  await page.waitForSelector('[role=dialog][data-mobile="true"] nav[aria-label="业务工作区"] a', {
    visible: true,
  });
  assert.equal(
    await page.$eval(sidebarToggle, (element) => element.getAttribute("aria-expanded")),
    "true",
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector('[role=dialog][data-mobile="true"]', { hidden: true });
  await page.waitForFunction(
    (selector) => {
      const button = document.querySelector(selector);
      return document.activeElement === button && button?.getAttribute("aria-expanded") === "false";
    },
    {},
    sidebarToggle,
  );
  if (process.env.LK_WORKBENCH_SCREENSHOT) {
    await page.screenshot({ path: process.env.LK_WORKBENCH_SCREENSHOT, fullPage: true });
  }
  canSubmit = false;
  await page.waitForFunction(
    (selector) => !document.querySelector(selector) && !!document.querySelector("#recent-records"),
    {},
    queue,
  );
  const definitions = await browser.newPage();
  definitions.setDefaultTimeout(8_000);
  definitions.on("pageerror", (error) => errors.push(String(error)));
  await definitions.setViewport({ width: 1440, height: 900 });
  await definitions.goto(new URL("/definition", web.url));
  await definitions.waitForSelector("input#search", { visible: true });
  await definitions.locator("input#search").fill("独立动作");
  await definitions.waitForFunction(
    () => document.querySelector("#entry-title")?.textContent === "独立动作",
  );
  assert.deepEqual(
    await definitions.$$eval("#catalog-detail [role=tab]", (tabs) =>
      tabs.map((el) => el.textContent),
    ),
    ["动作 2"],
  );
  const summaries = await definitions.$$eval(
    "#catalog-detail [role=tabpanel] > [data-slot=collapsible] > [data-slot=collapsible-trigger]",
    (items) => items.map((item) => item.textContent ?? ""),
  );
  assert.equal(summaries.length, 2);
  assert.match(summaries[0] ?? "", /计算金额/);
  assert.match(summaries[1] ?? "", /发送通知/);
  assert.deepEqual(errors, []);
  console.log(
    "Browser passed: model-driven queues, record navigation and action, hot authorization, mobile width.",
  );
} finally {
  await browser.close();
  await web.stop(true);
}
