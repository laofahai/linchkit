import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import { createEventDeliveryStore, createNativeEventTick } from "./delivery";
import type { NativeRecordEvent } from "./types";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

async function withDatabase(
  run: (fixture: {
    writer: ReturnType<typeof createDatabase>;
    peer: ReturnType<typeof createDatabase>;
    namespace: string;
    key: { scope: string; model: string; id: string };
  }) => Promise<void>,
) {
  if (!url) throw new Error("Dedicated PostgreSQL required");
  const writer = createDatabase(url);
  const peer = createDatabase(url);
  const namespace = `event_test_${crypto.randomUUID()}`;
  const key = {
    scope: crypto.randomUUID(),
    model: JSON.stringify([namespace, "invoice"]),
    id: "one",
  };
  try {
    await migrateDatabase(writer);
    await run({ writer, peer, namespace, key });
  } finally {
    await Promise.all([writer.close(), peer.close()]);
  }
}

const subscriber = {
  id: "notify",
  entity: "invoice",
  version: "1",
  async handle(_event: NativeRecordEvent) {},
};

test.skipIf(!url)("a duplicate native create emits one reference-only event", () =>
  withDatabase(async ({ writer, peer, namespace, key }) => {
    const handled: NativeRecordEvent[] = [];
    const binding = {
      namespace,
      subscribers: [
        {
          ...subscriber,
          async handle(event: NativeRecordEvent) {
            handled.push(event);
          },
        },
      ],
    };
    const records = createRecordStore(writer, binding);
    const replica = createRecordStore(peer, binding);
    const values = { amount: 34, confidential: "internal" };
    const results = await Promise.all([
      records.create({ ...key, values }),
      replica.create({ ...key, values }),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await replica.create({ ...key, values: { amount: 36 } })).toEqual({ conflict: true });
    const tick = createNativeEventTick(peer, binding);
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
    expect(handled).toEqual([
      {
        eventId: expect.any(String),
        deliveryId: expect.any(String),
        scope: key.scope,
        namespace,
        entity: "invoice",
        recordId: "one",
        kind: "created",
      },
    ]);
  }),
);

test.skipIf(!url)("rolling back a shared transaction removes the record and its deliveries", () =>
  withDatabase(async ({ writer, peer, namespace, key }) => {
    const binding = { namespace, subscribers: [subscriber] };
    const records = createRecordStore(writer, binding);
    const tick = createNativeEventTick(peer, binding);
    await expect(
      writer.orm.transaction(async (tx) => {
        await records.withTransaction(tx).create({ ...key, values: {} });
        expect(await tick()).toBe(false);
        throw new Error("rollback requested");
      }),
    ).rejects.toThrow("rollback requested");
    expect(await createRecordStore(peer).read(key)).toBeNull();
    expect(await tick()).toBe(false);
    await writer.orm.transaction((tx) =>
      records.withTransaction(tx).create({ ...key, values: {} }),
    );
    expect(await tick()).toBe(true);
  }),
);

test.skipIf(!url)("an outbox insert failure rolls back a direct record write", () =>
  withDatabase(async ({ writer, peer, namespace, key }) => {
    // Model a database failure after writing the row and event but before all deliveries persist.
    const binding = { namespace, subscribers: [subscriber, subscriber] };
    await expect(createRecordStore(writer, binding).create({ ...key, values: {} })).rejects.toThrow(
      "Failed query",
    );
    expect(await createRecordStore(peer).read(key)).toBeNull();
    const events = await peer.client`
      select id from linchkit_native_record_events where scope = ${key.scope}
    `;
    expect(events).toHaveLength(0);
  }),
);

test.skipIf(!url)("only applied edits and transitions append native events", () =>
  withDatabase(async ({ writer, peer, namespace, key }) => {
    const applied: NativeRecordEvent["kind"][] = [];
    const binding = {
      namespace,
      subscribers: [
        {
          ...subscriber,
          async handle(event: NativeRecordEvent) {
            applied.push(event.kind);
          },
        },
      ],
    };
    const records = createRecordStore(writer, binding);
    await records.create({
      ...key,
      values: { amount: 34 },
      initialState: { field: "state", value: "new" },
    });
    const edit = {
      ...key,
      revision: 0,
      patch: { amount: 35 },
      state: { field: "state", initial: "new", expected: "new" },
    };
    expect(await records.edit(edit)).toMatchObject({ values: { amount: 35 } });
    expect(await records.edit(edit)).toBeNull();
    const transition = { ...key, field: "state", initial: "new", from: "new", to: "sent" };
    expect(await records.transition(transition)).toMatchObject({ values: { state: "sent" } });
    expect(await records.transition(transition)).toEqual({ conflict: true });
    const tick = createNativeEventTick(peer, binding);
    for (let i = 0; i < 3; i++) expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
    expect(applied.sort()).toEqual(["created", "edited", "transitioned"]);
  }),
);

test.skipIf(!url)(
  "a failure retries independently across workers with the original delivery identity",
  () =>
    withDatabase(async ({ writer, peer, namespace, key }) => {
      const attempted: NativeRecordEvent[] = [];
      const secondary: NativeRecordEvent[] = [];
      const retrying = {
        ...subscriber,
        async handle(event: NativeRecordEvent) {
          attempted.push(event);
          if (attempted.length === 1) throw new Error("network unavailable");
        },
      };
      const other = {
        ...subscriber,
        id: "archive",
        async handle(event: NativeRecordEvent) {
          secondary.push(event);
        },
      };
      const records = createRecordStore(writer, { namespace, subscribers: [retrying, other] });
      await records.create({ ...key, values: {} });
      const tick = createNativeEventTick(writer, {
        namespace,
        subscribers: [retrying],
        retryBaseMs: 1,
      });
      expect(await tick()).toBe(true);
      expect(
        await createNativeEventTick(peer, {
          namespace,
          subscribers: [{ ...retrying, version: "2" }],
        })(),
      ).toBe(false);
      expect(
        await createNativeEventTick(peer, {
          namespace,
          subscribers: [{ ...retrying, entity: "purchase" }],
        })(),
      ).toBe(false);
      expect(
        await createNativeEventTick(peer, {
          namespace: `${namespace}_other`,
          subscribers: [retrying],
        })(),
      ).toBe(false);
      expect(await createNativeEventTick(peer, { namespace, subscribers: [other] })()).toBe(true);
      const restarted = createNativeEventTick(peer, { namespace, subscribers: [retrying, other] });
      expect(await restarted()).toBe(true);
      expect(await restarted()).toBe(false);
      expect(attempted).toHaveLength(2);
      expect(attempted[0]).toEqual(attempted[1]);
      expect(secondary).toHaveLength(1);
      expect(secondary[0]?.eventId).toBe(attempted[0]?.eventId);
      expect(secondary[0]?.deliveryId).not.toBe(attempted[0]?.deliveryId);
    }),
);

test.skipIf(!url)(
  "a competing claimant can reclaim an expired lease and fence stale settlements",
  () =>
    withDatabase(async ({ writer, peer, namespace, key }) => {
      const binding = { namespace, subscribers: [subscriber] };
      await createRecordStore(writer, binding).create({ ...key, values: {} });
      const events = createEventDeliveryStore(writer.client, binding);
      const replica = createEventDeliveryStore(peer.client, binding);
      const attempts = await Promise.all([events.claim(100), replica.claim(100)]);
      expect(attempts.filter(Boolean)).toHaveLength(1);
      const first = attempts.find((attempt) => attempt !== null);
      if (!first) throw new Error("Expected a delivery");
      await writer.client`select pg_sleep(0.12)`;
      expect(await events.complete(first)).toBe(false);
      const reclaimed = await replica.claim(1_000);
      if (!reclaimed) throw new Error("Expected an expired delivery to be reclaimed");
      expect(reclaimed.event).toEqual(first.event);
      expect(reclaimed.attempts).toBe(2);
      expect(await events.complete(first)).toBe(false);
      expect(await events.fail(first, "handler_failed", 1)).toBe(false);
      expect(await replica.complete(reclaimed)).toBe(true);
      expect(await events.claim(1_000)).toBeNull();
    }),
);

test.skipIf(!url)("a final attempt that crashes is recorded as failed after lease expiry", () =>
  withDatabase(async ({ writer, peer, namespace, key }) => {
    const binding = { namespace, subscribers: [subscriber] };
    await createRecordStore(writer, binding).create({ ...key, values: {} });
    const store = createEventDeliveryStore(writer.client, binding);
    const replica = createEventDeliveryStore(peer.client, binding);
    for (let attempt = 1; attempt <= 5; attempt++) {
      const delivery = await store.claim(100);
      if (!delivery) throw new Error("Expected a delivery attempt");
      expect(delivery.attempts).toBe(attempt);
      await writer.client`select pg_sleep(0.12)`;
    }
    expect(await replica.claim(1_000)).toBeNull();
    const [delivery] = await peer.client`
      select d.status, d.error, d.attempts, d.lease_token
      from linchkit_native_event_deliveries d join linchkit_native_record_events e on e.id = d.event_id
      where e.scope = ${key.scope}
    `;
    expect(delivery).toEqual({
      status: "failed",
      error: "lease_expired",
      attempts: 5,
      lease_token: null,
    });
  }),
);
