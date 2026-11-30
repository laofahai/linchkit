import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type Database } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import { nativeEventDeliveries, nativeRecordEvents } from "../storage/schema";
import { createNativeEventTick } from "./delivery";
import type { NativeRecordEvent } from "./types";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const script = new URL("./admin.ts", import.meta.url).pathname;

async function runAdmin(args: string[], databaseUrl?: string, runtimeArgs = ["--no-env-file"]) {
  // The missing-runtime-flag negative case must not discover a developer's dotenv files.
  const directory = await mkdtemp(join(tmpdir(), "linchkit-event-admin-"));
  try {
    const child = Bun.spawn([process.execPath, ...runtimeArgs, script, ...args], {
      cwd: directory,
      env: databaseUrl ? { DATABASE_URL: databaseUrl } : {},
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function target(scope: string, namespace: string) {
  return ["--scope", scope, "--namespace", namespace];
}

function replay(args: string[], deliveryId: string, attempts: string) {
  return ["replay", ...args, "--delivery-id", deliveryId, "--attempts", attempts];
}

async function seedDelivery(
  database: Database,
  fixture: { scope: string; namespace: string; status: "failed" | "pending" | "succeeded" },
) {
  const id = crypto.randomUUID();
  await database.orm.transaction(async (tx) => {
    await tx.insert(nativeRecordEvents).values({
      id,
      scope: fixture.scope,
      namespace: fixture.namespace,
      entity: "payment",
      recordId: id,
      kind: "created",
    });
    await tx.insert(nativeEventDeliveries).values({
      id,
      eventId: id,
      subscriberId: "archive",
      subscriberVersion: "1",
      status: fixture.status,
      attempts: 5,
    });
  });
  return id;
}

test("event administration requires a scope, namespace and explicit database connection", async () => {
  const [noScope, noNamespace, noUrl, defaultDotenv, customDotenv] = await Promise.all([
    runAdmin(["list-failed", "--namespace", "payments"]),
    runAdmin(["list-failed", "--scope", "tenant"]),
    runAdmin(["list-failed", ...target("tenant", "payments")]),
    runAdmin(["list-failed", ...target("tenant", "payments")], undefined, []),
    runAdmin(["list-failed", ...target("tenant", "payments")], undefined, [
      "--no-env-file",
      "--env-file=/dev/null",
    ]),
  ]);
  expect(noScope).toMatchObject({ code: 1, stderr: expect.stringContaining("--scope") });
  expect(noNamespace).toMatchObject({ code: 1, stderr: expect.stringContaining("--namespace") });
  expect(noUrl).toMatchObject({ code: 1, stderr: expect.stringContaining("DATABASE_URL") });
  expect(defaultDotenv).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--no-env-file"),
  });
  expect(customDotenv).toMatchObject({ code: 1, stderr: expect.stringContaining("--no-env-file") });
});

test("replay rejects invalid or overflowing attempt counts and invalid delivery IDs", async () => {
  const args = target("tenant", "payments");
  const id = crypto.randomUUID();
  const results = await Promise.all([
    runAdmin(replay(args, id, "2147483647")),
    runAdmin(replay(args, id, "1.5")),
    runAdmin(replay(args, id, "")),
    runAdmin(replay(args, "no-id", "5")),
  ]);
  for (const result of results.slice(0, 3)) {
    expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("--attempts") });
  }
  expect(results[3]).toMatchObject({ code: 1, stderr: expect.stringContaining("--delivery-id") });
});

test("failed delivery listing rejects unbounded pages and malformed cursors", async () => {
  const args = ["list-failed", ...target("tenant", "payments")];
  const [empty, oversized, cursor] = await Promise.all([
    runAdmin([...args, "--limit", "0"]),
    runAdmin([...args, "--limit", "201"]),
    runAdmin([...args, "--after", "invalid"]),
  ]);
  expect(empty).toMatchObject({ code: 1, stderr: expect.stringContaining("--limit") });
  expect(oversized).toMatchObject({ code: 1, stderr: expect.stringContaining("--limit") });
  expect(cursor).toMatchObject({ code: 1, stderr: expect.stringContaining("--after") });
});

test.skipIf(!url)("failed delivery pagination continues after replaying the cursor", async () => {
  if (!url) throw new Error("Dedicated PostgreSQL required");
  const database = createDatabase(url);
  const scope = crypto.randomUUID();
  const namespace = `event_admin_${crypto.randomUUID()}`;
  const args = target(scope, namespace);
  const list = ["list-failed", ...args, "--limit", "1"];
  try {
    await migrateDatabase(database);
    const fixture = { scope, namespace, status: "failed" } as const;
    const ids = await Promise.all([
      seedDelivery(database, fixture),
      seedDelivery(database, fixture),
    ]);
    const [first, second] = ids.sort();
    if (!first || !second) throw new Error("Expected two failed deliveries");
    const pageOne = await runAdmin(list, url);
    expect(pageOne.code).toBe(0);
    expect(JSON.parse(pageOne.stdout)).toMatchObject({
      deliveries: [{ deliveryId: first }],
      nextCursor: first,
    });
    expect((await runAdmin(replay(args, first, "5"), url)).code).toBe(0);

    const pageTwo = await runAdmin([...list, "--after", first], url);
    expect(pageTwo.code).toBe(0);
    expect(JSON.parse(pageTwo.stdout)).toMatchObject({
      deliveries: [{ deliveryId: second }],
      nextCursor: null,
    });
  } finally {
    await database.close();
  }
});

test.skipIf(!url)(
  "event administration scopes failures and replays a specific failure once",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    const otherScope = crypto.randomUUID();
    const namespace = `event_admin_${crypto.randomUUID()}`;
    const otherNamespace = `${namespace}_other`;
    const args = target(scope, namespace);
    const seen: NativeRecordEvent[] = [];
    const subscriber = {
      id: "notify",
      entity: "payment",
      version: "1",
      async handle(event: NativeRecordEvent) {
        seen.push(event);
        if (seen.length < 7) throw new Error("handler details are private");
      },
    };
    const binding = { namespace, subscribers: [subscriber] };
    const tick = createNativeEventTick(database, { ...binding, retryBaseMs: 1 });
    const list = async () => {
      const result = await runAdmin(["list-failed", ...args], url);
      expect(result.code).toBe(0);
      return JSON.parse(result.stdout).deliveries;
    };

    try {
      await migrateDatabase(database);
      await createRecordStore(database, binding).create({
        scope,
        model: JSON.stringify([namespace, "payment"]),
        id: "pay-1",
        values: { privateAccount: "example account" },
      });
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await tick()).toBe(true);
        await Bun.sleep(20);
      }
      expect(seen).toHaveLength(5);
      const [event] = seen;
      if (!event) throw new Error("Expected a delivery");

      const fixtures = [
        { scope: otherScope, namespace, status: "failed" },
        { scope, namespace: otherNamespace, status: "failed" },
        { scope, namespace, status: "succeeded" },
        { scope, namespace, status: "pending" },
      ] as const;
      await Promise.all(fixtures.map((fixture) => seedDelivery(database, fixture)));

      expect(await list()).toEqual([
        {
          ...event,
          subscriberId: "notify",
          subscriberVersion: "1",
          status: "failed",
          attempts: 5,
          maxAttempts: 5,
          error: "handler_failed",
          failedAt: expect.any(String),
        },
      ]);
      const wrongTargets = [target(otherScope, namespace), target(scope, otherNamespace)];
      for (const wrongTarget of wrongTargets) {
        const result = await runAdmin(replay(wrongTarget, event.deliveryId, "5"), url);
        expect(result).toMatchObject({ code: 1, stdout: "" });
      }

      const command = replay(args, event.deliveryId, "5");
      const simultaneous = await Promise.all([runAdmin(command, url), runAdmin(command, url)]);
      expect(simultaneous.map(({ code }) => code).sort()).toEqual([0, 1]);
      expect(JSON.parse(simultaneous.find(({ code }) => code === 0)?.stdout ?? "null")).toEqual({
        ...event,
        subscriberId: "notify",
        subscriberVersion: "1",
        status: "pending",
        attempts: 5,
        maxAttempts: 6,
        previousError: "handler_failed",
        requeuedAt: expect.any(String),
      });
      expect(await list()).toEqual([]);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(false);
      expect(await list()).toMatchObject([{ deliveryId: event.deliveryId, attempts: 6 }]);
      expect((await runAdmin(command, url)).code).toBe(1);
      const next = replay(args, event.deliveryId, "6");
      expect((await runAdmin(next, url)).code).toBe(0);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(false);
      expect((await runAdmin(replay(args, event.deliveryId, "7"), url)).code).toBe(1);
      expect(await list()).toEqual([]);
      expect(seen).toEqual(Array.from({ length: 7 }, () => event));
    } finally {
      await database.close();
    }
  },
  15_000,
);
