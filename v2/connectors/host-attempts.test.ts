import { expect, test } from "bun:test";
import { type Actor, createRuntime } from "../core";
import { installPackFactory, type PackEnvironment } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createHostRecordAction, type HostRecordAction } from "./actions";

import { createHostReceiptLookup } from "./host-attempts";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)("keyed host writes are fenced across concurrent calls and reloads", async () => {
  if (!url) throw new Error("Dedicated PostgreSQL database required");
  const first = createDatabase(url);
  const second = createDatabase(url);
  const scope = `attempt-${crypto.randomUUID()}`;
  const actor: Actor = {
    id: crypto.randomUUID(),
    principalId: crypto.randomUUID(),
    kind: "session",
    scope,
    grants: ["archive_record", "archive_without_evidence"],
  };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const retryStarted = Promise.withResolvers<void>();
  const finishRetry = Promise.withResolvers<void>();
  let writes = 0;
  let connected = false;
  const action: HostRecordAction = async (_actor, id) => {
    if (id === 44 && !connected) return { hostError: "host_unavailable" };
    writes++;
    if (id === 44) {
      retryStarted.resolve();
      await finishRetry.promise;
    }
    if (id === 42) {
      entered.resolve();
      await finish.promise;
      return { hostError: "host_outcome_unverified" };
    }
    return { evidence: "Verified fixture state" };
  };
  const host = {
    scope,
    reader: {
      async describe() {
        return [];
      },
      async read() {
        return null;
      },
    },
    actions: { archive: action },
  };
  const factory = (environment: PackEnvironment) => ({
    name: "Attempt fixture",
    version: "1",
    operations: [
      createHostRecordAction({
        environment,
        binding: "archive",
        name: "archive_record",
        title: "Archive",
        description: "Archive the selected fixture record.",
      }),
      {
        name: "archive_without_evidence",
        title: "Archive without evidence",
        description: "Simulate a custom installed writer claiming confirmation.",
        hostBinding: "archive",
        inputSchema: {
          type: "object" as const,
          properties: {},
          required: [],
          additionalProperties: false as const,
        },
        async execute() {
          writes++;
          return {
            record: "45",
            summary: "Claimed verification",
            findings: [],
            output: { verified: true },
          };
        },
      },
    ],
  });
  try {
    await migrateDatabase(first);
    const install = async (db: typeof first) =>
      createRuntime((await installPackFactory(db, factory, host)).pack, actor);
    const a = await install(first);
    const b = await install(second);
    expect(a.catalog[0]?.inputSchema.properties).toHaveProperty("request_key");
    expect(a.catalog[0]?.inputSchema.required).toContain("request_key");
    expect(a.catalog[0]?._meta?.["linchkit/host-write"]).toBe(true);
    const uncertain = { id: 42, request_key: "write-uncertain" };
    const pending = a.invoke("archive_record", uncertain);
    try {
      await entered.promise;
      expect(await b.invoke("archive_record", uncertain)).toEqual({
        ok: false,
        error: "host_outcome_unverified",
      });
      expect(await b.invoke("archive_record", { ...uncertain, id: 43 })).toEqual({
        ok: false,
        error: "record_conflict",
      });
      expect(writes).toBe(1);
    } finally {
      finish.resolve();
      expect(await pending).toEqual({ ok: false, error: "host_outcome_unverified" });
    }
    const success = { id: 43, request_key: "write-confirmed" };
    const outcome = await a.invoke("archive_record", success);
    expect(outcome).toMatchObject({ ok: true, report: { output: { id: 43, verified: true } } });
    await first.close();
    const restarted = await install(second);
    expect(await restarted.invoke("archive_record", uncertain)).toEqual({
      ok: false,
      error: "host_outcome_unverified",
    });
    expect(await restarted.invoke("archive_record", success)).toEqual(outcome);
    const { pack } = await installPackFactory(second, factory, host);
    const delegated = createRuntime(pack, { ...actor, id: crypto.randomUUID(), kind: "agent" });
    expect(await delegated.invoke("archive_record", success)).toEqual({
      ok: false,
      error: "host_access_denied",
    });
    expect(
      await createRuntime(pack, { ...actor, grants: [] }).invoke("archive_record", success),
    ).toEqual({ ok: false, error: "operation_unavailable" });
    expect(writes).toBe(2);
    const retryable = { id: 44, request_key: "write-not-dispatched" };
    expect(await restarted.invoke("archive_record", retryable)).toEqual({
      ok: false,
      error: "host_unavailable",
    });
    const lookup = createHostReceiptLookup(second, pack);
    expect(await lookup(actor, "archive_record", retryable.request_key)).toMatchObject({
      status: "not_dispatched",
      error: "host_unavailable",
      finishedAt: expect.any(String),
    });
    expect(await delegated.invoke("archive_record", retryable)).toMatchObject({
      error: "host_access_denied",
    });
    expect(await restarted.invoke("archive_record", { ...retryable, id: 43 })).toMatchObject({
      error: "record_conflict",
    });
    expect(writes).toBe(2);
    connected = true;
    const retried = restarted.invoke("archive_record", retryable);
    try {
      await retryStarted.promise;
      expect(await lookup(actor, "archive_record", retryable.request_key)).toMatchObject({
        status: "pending",
        finishedAt: null,
      });
      expect(await b.invoke("archive_record", retryable)).toMatchObject({
        error: "host_outcome_unverified",
      });
    } finally {
      finishRetry.resolve();
    }
    expect(await retried).toMatchObject({ ok: true });
    expect(await lookup(actor, "archive_record", retryable.request_key)).toMatchObject({
      status: "verified",
    });
    expect(writes).toBe(3);
    const unproven = { request_key: "claimed-without-evidence" };
    const unverified = { ok: false, error: "host_outcome_unverified" } as const;
    expect(await restarted.invoke("archive_without_evidence", unproven)).toEqual(unverified);
    expect(await b.invoke("archive_without_evidence", unproven)).toEqual(unverified);
    expect(writes).toBe(4);
  } finally {
    finishRetry.resolve();
    finish.resolve();
    await Promise.allSettled([first.close(), second.close()]);
  }
});
