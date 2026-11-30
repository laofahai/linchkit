import { expect, test } from "bun:test";
import { createDatabase } from "./database";
import { createDecisionStore } from "./decisions";
import { migrateDatabase } from "./migrate";
import { createRecordStore } from "./records";
import { nativeRecords } from "./schema";

const url = process.env.LINCHKIT_STORAGE_TEST_URL;

test.skipIf(!url)("migrates once and records one immutable decision per organization", async () => {
  if (!url) throw new Error("LINCHKIT_STORAGE_TEST_URL is required");
  const first = createDatabase(url);
  const second = createDatabase(url);

  try {
    await Promise.all([migrateDatabase(first), migrateDatabase(second)]);
    const store = createDecisionStore(first);
    const peer = createDecisionStore(second);
    const scope = crypto.randomUUID();
    const draft = { scope, proposal: "test", actor: "alice", revision: "v1" };

    const results = await Promise.all([
      store.decide({ ...draft, decision: "approved" }),
      peer.decide({ ...draft, actor: "bob", decision: "rejected" }),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await peer.read(scope, draft.proposal)).toEqual(results[0]);

    const otherScope = crypto.randomUUID();
    expect(await peer.read(otherScope, draft.proposal)).toBeNull();
    expect(await peer.decide({ ...draft, scope: otherScope, decision: "rejected" })).toMatchObject({
      decision: "rejected",
      scope: otherScope,
    });
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test.skipIf(!url)(
  "native records persist across connections, isolate models and scopes, and fence duplicate creation",
  async () => {
    if (!url) throw new Error("LINCHKIT_STORAGE_TEST_URL is required");
    const first = createDatabase(url);
    const second = createDatabase(url);
    try {
      await migrateDatabase(first);
      const records = createRecordStore(first);
      const peer = createRecordStore(second);
      const key = { scope: crypto.randomUUID(), model: "product", id: "SKU-0001" };
      const firstAttempt = { label: "Widget", available: true, count: 0 };
      const repeat = { count: 0, available: true, label: "Widget" };
      const [created, replayed] = await Promise.all([
        records.create({ ...key, values: firstAttempt }),
        peer.create({ ...key, values: repeat }),
      ]);
      if ("conflict" in created) throw new Error("Fresh record creation conflicted");
      expect(created).toMatchObject({ ...key, values: firstAttempt });
      expect(replayed).toEqual(created);
      expect(await peer.create({ ...key, values: { ...repeat, count: 1 } })).toEqual({
        conflict: true,
      });
      expect(await peer.create({ ...key, values: { label: "Widget" } })).toEqual({
        conflict: true,
      });
      expect(await peer.read(key)).toEqual(created);
      for (const otherKey of [
        { ...key, scope: crypto.randomUUID() },
        { ...key, model: "stock" },
      ]) {
        expect(await peer.read(otherKey)).toBeNull();
        expect(await peer.create({ ...otherKey, values: { count: 1 } })).toMatchObject({
          ...otherKey,
          values: { count: 1 },
        });
      }
      const concurrentKey = { ...key, id: "SKU-0002" };
      const attempts = await Promise.all([
        records.create({ ...concurrentKey, values: { count: 1 } }),
        peer.create({ ...concurrentKey, values: { count: 2 } }),
      ]);
      expect(attempts.filter((entry) => "conflict" in entry)).toHaveLength(1);
      const winner = await peer.read(concurrentKey);
      if (!winner) throw new Error("Missing result of concurrent create");
      expect(attempts).toContainEqual(winner);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  },
);

test.skipIf(!url)(
  "only one competing transition wins and creation retries preserve the new state",
  async () => {
    if (!url) throw new Error("LINCHKIT_STORAGE_TEST_URL is required");
    const first = createDatabase(url);
    const second = createDatabase(url);
    try {
      await migrateDatabase(first);
      const store = createRecordStore(first);
      const peer = createRecordStore(second);
      const key = { scope: crypto.randomUUID(), model: "purchase", id: "order" };
      const values = { amount: 12 };
      const initialState = { field: "status", value: "draft" };
      const transition = {
        ...key,
        field: "status",
        initial: "draft",
        from: "draft",
        to: "submitted",
      };
      expect(await store.create({ ...key, values, initialState })).toMatchObject({
        values: { ...values, status: "draft" },
      });
      expect(await store.transition({ ...transition, scope: crypto.randomUUID() })).toBeNull();
      const outcomes = await Promise.all([
        store.transition(transition),
        peer.transition({ ...transition, to: "cancelled" }),
      ]);
      expect(outcomes.filter((outcome) => outcome && "conflict" in outcome)).toHaveLength(1);
      const winner = await peer.read(key);
      if (!winner) throw new Error("Transition lost the stored record");
      expect(outcomes).toContainEqual(winner);
      expect(await store.create({ ...key, values, initialState })).toEqual(winner);
      expect(await store.create({ ...key, values: { amount: 13 }, initialState })).toEqual({
        conflict: true,
      });
      const guarded = { ...key, id: "review-revision" };
      await store.create({ ...guarded, values, initialState });
      const review = { ...transition, ...guarded, trackRevision: true };
      await peer.edit({
        ...guarded,
        revision: 0,
        patch: { amount: 15 },
        state: {
          field: initialState.field,
          initial: initialState.value,
          expected: initialState.value,
        },
      });
      expect(await store.transition({ ...review, expectedRevision: 0 })).toEqual({
        recordStale: true,
      });
      const reviewers = await Promise.all([
        store.transition({ ...review, expectedRevision: 1 }),
        peer.transition({ ...review, expectedRevision: 1, to: "cancelled" }),
      ]);
      expect(reviewers.filter((row) => row && "recordStale" in row)).toHaveLength(1);
      expect(
        reviewers.filter((row) => row && "values" in row && row.values._edit_revision === 2),
      ).toHaveLength(1);
      const old = { ...key, id: "pre-upgrade" };
      // Simulate an existing row from migration 0001 (before immutable creation values).
      await first.orm.insert(nativeRecords).values({ ...old, values });
      expect(await store.transition({ ...transition, ...old })).toMatchObject({
        values: { ...values, status: "submitted" },
      });
      expect(await store.create({ ...old, values, initialState })).toMatchObject({
        values: { ...values, status: "submitted" },
      });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  },
);
