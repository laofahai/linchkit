// Run with a dedicated local PostgreSQL database and system Chrome.
import assert from "node:assert/strict";
import type { Page } from "puppeteer-core";
import { launchBrowser } from "../../../e2e/browser/helpers/browser";
import { createJobStore } from "../../../v2/background/jobs";
import { createFindingProposals } from "../../../v2/background/proposals";
import { hostedHandler } from "../../../v2/hosted";
import { createIdentityStore } from "../../../v2/identity";
import { installedPack } from "../../../v2/installed";
import { createDatabase } from "../../../v2/storage/database";
import { migrateDatabase } from "../../../v2/storage/migrate";

const url = new URL(process.env.LINCHKIT_TEST_DATABASE_URL ?? "");
assert.equal(url.hostname, "127.0.0.1");
const db = createDatabase(url.href);
const browser = await launchBrowser();
let handle: ReturnType<typeof hostedHandler> | undefined;
const web = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => handle?.(req) ?? new Response(null, { status: 503 }),
});
const org = `rehearsal-${crypto.randomUUID()}`;
const password = crypto.randomUUID();
const progress = 'section[aria-label="变更处理进度"]';

async function clickText(page: Page, selector: string, text: string) {
  const found = await page
    .waitForFunction(
      ({ selector, text }) =>
        [...document.querySelectorAll(selector)].find(
          (element) => element.textContent?.trim() === text,
        ),
      { timeout: 8_000 },
      { selector, text },
    )
    .catch(async (cause) => {
      const labels = await page.$$eval(selector, (controls) =>
        controls.map((control) => control.textContent?.trim()),
      );
      throw new Error(`Missing ${text} in ${selector}. Found ${labels.join(", ")}`, { cause });
    });
  const control = found.asElement();
  assert(control, `Missing visible control ${text}`);
  await control.click();
  await found.dispose();
}

try {
  await migrateDatabase(db);
  handle = hostedHandler({
    database: db,
    pack: await installedPack(db),
    origin: web.url,
    revision: "test",
  });
  const identity = createIdentityStore(db.orm, web.url);
  const grants = ["investigate", "review_organization_proposal"];
  for (const [username, permissions] of [
    ["owner", grants],
    ["reviewer", ["investigate"]],
  ] as const) {
    await identity.bootstrap({
      organization: org,
      username,
      password,
      role: "member",
      grants: [...permissions],
    });
  }
  const jobs = createJobStore(db.client);
  async function sample(question: string, summary: string) {
    const query = { from: new Date().toISOString(), to: "", limit: 10 };
    await Bun.sleep(10);
    query.to = new Date().toISOString();
    const request = { source: "synthetic-checklist", question, query };
    const job = await jobs.enqueue({ organization: org, key: crypto.randomUUID(), request });
    const claim = await jobs.claim("browser-rehearsal", 10_000, [request.source]);
    assert.equal(claim?.id, job.id);
    const id = crypto.randomUUID();
    assert(
      await jobs.complete(job.id, claim.token, {
        source: request.source,
        query,
        status: "finding",
        summary,
        reviewedObservations: 1,
        evidence: [{ id, occurredAt: query.from, summary }],
      }),
    );
    return { job, id };
  }
  const baseline = await sample("核对收货清单", "演练原单的复核说明为空。");
  const proposals = createFindingProposals(db);
  const investigator = { id: "fixture-author", scope: org, kind: "session" as const, grants };
  const proposal = await proposals.propose(investigator, baseline.job.id, {
    target: "organization",
    kind: "configuration",
    resource: "收货清单",
    baseRevision: "v1",
    diff: "增加复核说明栏。",
    expected: "后续收货清单填写复核说明。",
    evidenceIds: [baseline.id],
  });
  await proposals.decide(investigator, proposal.id, "approved");
  async function open(username: string) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.goto(new URL(`/investigations?job=${baseline.job.id}`, web.url).href);
    await page.type("[name=organization]", org);
    await page.type("[name=username]", username);
    await page.type("[name=password]", password);
    await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
    return page;
  }
  const owner = await open("owner");
  await owner.waitForSelector(`${progress} [name=summary]`, { visible: true });
  await owner.type(`${progress} [name=summary]`, "合成验收已启用清单 v2。");
  await owner.type(`${progress} [name=reference]`, "fixture-checklist-v2");
  await clickText(owner, `${progress} button`, "登记执行回执");
  await owner.waitForFunction(
    (selector) => document.querySelector(selector)?.textContent?.includes("fixture-checklist-v2"),
    {},
    progress,
  );
  const appliedAt = await owner.evaluate(async (id) => {
    const state = await fetch(`/api/proposals/${id}/followup`).then((r) => r.json());
    return Date.parse(state.delivery.appliedAt);
  }, proposal.id);
  assert(Number.isFinite(appliedAt));
  await Bun.sleep(Math.max(0, appliedAt - Date.now() + 1));
  const post = await sample("复查后续清单", "一张合成的后续清单填写了复核说明。");
  const reviewer = await open("reviewer");
  await clickText(reviewer, `${progress} button`, "选择后续调查并复查");
  await reviewer.waitForSelector(`${progress} button[role=combobox]`, { visible: true });
  await reviewer.click(`${progress} button[role=combobox]`);
  const sampleChoice = await reviewer.waitForFunction(() =>
    [...document.querySelectorAll('[role="option"]')].find((item) =>
      item.textContent?.includes("复查后续清单"),
    ),
  );
  const sampleOption = sampleChoice.asElement();
  assert(sampleOption);
  await sampleOption.click();
  await sampleChoice.dispose();
  const outcome = `${progress} form:has([name=note])`;
  const evidence = `${outcome} button[role=checkbox]`;
  await reviewer.waitForSelector(evidence, { visible: true });
  await reviewer.focus(evidence);
  await reviewer.keyboard.press("Space");
  await reviewer.waitForSelector(`${evidence}[aria-checked=true]`, { visible: true });
  await reviewer.focus(`${outcome} button[role=combobox]`);
  await reviewer.keyboard.press("ArrowDown");
  await clickText(reviewer, '[role="option"]', "现有证据难以判断");
  const note = "一个样本不足以判断长期效果。";
  await reviewer.type(`${outcome} [name=note]`, note);
  assert.deepEqual(
    await reviewer.$eval(outcome, (form) => {
      if (!(form instanceof HTMLFormElement)) throw new Error("Missing outcome form");
      const values = new FormData(form);
      return {
        evidence: values.getAll("evidenceIds"),
        note: values.get("note"),
        selected: form.querySelector("button[role=combobox]")?.textContent?.trim(),
      };
    }),
    { evidence: [post.id], note, selected: "现有证据难以判断" },
  );
  await reviewer.focus(`${outcome} button[type=submit]`);
  const [saved] = await Promise.all([
    reviewer.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/proposals/${proposal.id}/outcome`,
      { timeout: 8_000 },
    ),
    reviewer.keyboard.press("Enter"),
  ]);
  assert(saved.ok(), `Review returned ${saved.status()}`);
  async function assertSavedReview() {
    await reviewer.waitForFunction(
      ({ selector, id }) => {
        const section = document.querySelector(selector);
        return (
          section?.textContent?.includes("一个样本不足以判断长期效果。") &&
          !!section.querySelector(`a[href="/investigations?job=${id}"]`)
        );
      },
      {},
      { selector: progress, id: post.job.id },
    );
  }
  await assertSavedReview();
  await reviewer.reload();
  await assertSavedReview();
  console.log(
    "Browser: manual delivery, independent evidence selection and durable outcome verified.",
  );
} finally {
  web.stop(true);
  await browser.close();
  await db.close();
}
