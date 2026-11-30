// Build with bun run v2:build-web before running this browser regression.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { webHandler } from "../../../v2/adapters/http";

const fixture = await mkdtemp(join(tmpdir(), "linchkit-preview-web-"));
process.env.LINCHKIT_TRIAL_DIR = fixture;
const { runtime } = await import("../../../v2/demo");
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: webHandler(runtime) });
try {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(server.url.origin);
    await page.waitForSelector('[data-slot="card"] table[aria-label="观察数据"]');
    const actionButton = (label: string) => page.locator(`button ::-p-text(${label})`);
    await actionButton("更新这份示例报告").click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[data-slot="badge"]')].some(
        (badge) => badge.textContent === "已更新报告",
      ),
    );
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector("main")?.textContent?.includes("已更新报告"),
    );
    await page.select("select#preview-shipment", "DEMO-002");
    await page.click("main form button[type=submit]");
    await page.waitForFunction(() =>
      document.querySelector("main")?.textContent?.includes("已核对项目满足要求"),
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors, []);
    if (process.env.LK_PREVIEW_SCREENSHOT)
      await page.screenshot({ path: process.env.LK_PREVIEW_SCREENSHOT, fullPage: true });
    console.log(
      "Browser passed: local preview decision persistence, shipment check and mobile width.",
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.stop(true);
  await rm(fixture, { recursive: true, force: true });
}
