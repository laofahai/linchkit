import assert from "node:assert/strict";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";

export async function verifyReceivingReview(origin: URL, job: string, password: string) {
  assert.equal(origin.hostname, "127.0.0.1");
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(origin.href);
    await page.type("[name=organization]", "warehouse");
    await page.type("[name=username]", "process-reviewer");
    await page.type("[name=password]", password);
    await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
    const link = `a[href="/investigations?job=${job}"]`;
    await page.waitForSelector(link);
    await Promise.all([page.waitForNavigation(), page.click(link)]);
    await page.waitForSelector('#detail a[href^="/?view="]');
    const links = await page.$$eval('#detail a[href^="/?view="]', (nodes) =>
      nodes.map((node) => (node as HTMLAnchorElement).href),
    );
    const records = [];
    for (const url of links) {
      await page.goto(url);
      await page.waitForSelector("main [data-record-title]");
      if (await page.$("main [data-record-id]")) {
        await page.click("main [data-record-id] [data-slot=collapsible-trigger]");
      }
      if (await page.$("main [data-record-changes]")) {
        await page.click("main [data-record-changes] [data-slot=collapsible-trigger]");
      }
      records.push({
        url,
        id: await page.$eval("main [data-record-id] code", (node) => node.textContent),
        name: await page.$eval("main [data-record-title]", (node) => node.textContent),
        changes: await page.$$eval("main [data-record-change]", (items) =>
          items.map((item) => item.textContent),
        ),
      });
    }
    return records;
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  const id = process.argv[2];
  assert(id && /^[a-f0-9-]{36}$/.test(id));
  console.log(
    JSON.stringify(
      await verifyReceivingReview(
        new URL(process.env.LINCHKIT_URL ?? "http://127.0.0.1:3196"),
        id,
        "LinchKit-local-receiving",
      ),
    ),
  );
}
