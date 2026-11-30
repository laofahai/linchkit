// Exercise the isolated receiving app after its Odoo record rule has been applied.
import assert from "node:assert/strict";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";

const origin = new URL(process.env.LINCHKIT_URL ?? "http://127.0.0.1:3200");
assert.equal(origin.hostname, "127.0.0.1");
const browser = await launchBrowser();
try {
  async function openLookup(username: string) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.goto(origin.href);
    await page.type("[name=organization]", "warehouse");
    await page.type("[name=username]", username);
    await page.type("[name=password]", "LinchKit-local-receiving");
    await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
    const nav = '#work-nav a[href="/?task=read_category"]';
    await page.waitForSelector(nav);
    assert.equal(
      await page.$eval(nav, (node) => node.previousElementSibling?.textContent),
      "外部系统记录",
    );
    await page.click(nav);
    await page.waitForSelector("#host-id");
    return page;
  }
  const warehouse = await openLookup("warehouse");
  const filter = "#host-search";
  const options = "#host-id option";
  await warehouse.waitForSelector(filter);
  await warehouse.type(filter, "进口");
  await warehouse.waitForFunction(
    (selector) => document.querySelector(selector)?.textContent === "没有匹配的记录",
    {},
    options,
  );
  await warehouse.$eval(filter, (node) => (node as HTMLInputElement).select());
  await warehouse.keyboard.press("Backspace");
  await warehouse.type(filter, "本地");
  await warehouse.waitForFunction(
    (selector) =>
      [...document.querySelectorAll(selector)].some((o) => o.textContent === "本地供应商"),
    {},
    options,
  );
  const id = await warehouse.$$eval(
    options,
    (items) => (items.find((i) => i.textContent === "本地供应商") as HTMLOptionElement).value,
  );
  await warehouse.select("#host-id", id);
  await Promise.all([warehouse.waitForNavigation(), warehouse.click("main button[type=submit]")]);
  await warehouse.waitForSelector("main details");
  assert.equal(await warehouse.$eval("main article h2", (node) => node.textContent), "本地供应商");
  assert.equal(
    await warehouse.$eval('main a[href="/?task=read_category"]', (a) => a.getAttribute("href")),
    "/?task=read_category",
  );

  // This supervisor has the host read grant and no action that can search relation candidates.
  const supervisor = await openLookup("supervisor");
  await supervisor.waitForSelector("#host-id");
  assert.equal(await supervisor.$(filter), null);
  await supervisor.type("#host-id", id);
  await Promise.all([supervisor.waitForNavigation(), supervisor.click("main button[type=submit]")]);
  await supervisor.waitForSelector("main details");
  assert.equal(await supervisor.$eval("main details code", (node) => node.textContent), id);
  assert.equal(await supervisor.$eval("main article h2", (node) => node.textContent), "本地供应商");
  console.log(
    "Verified role-scoped host search, hidden Odoo candidate, record lookup and return navigation.",
  );
} finally {
  await browser.close();
}
