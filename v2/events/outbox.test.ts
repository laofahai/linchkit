import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "installed native writes persist an event fact without any subscribers",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const db = createDatabase(url);
    try {
      await migrateDatabase(db);
      const scope = crypto.randomUUID();
      const namespace = "outbox_fact_test";
      const records = createRecordStore(db, { namespace, subscribers: [] });
      await records.create({
        scope,
        model: JSON.stringify([namespace, "invoice"]),
        id: "one",
        values: { confidential: "internal" },
      });
      const [migration] =
        await db.client`select to_regclass('linchkit_native_record_events') as event_table`;
      expect(migration?.event_table).toBe("linchkit_native_record_events");
      const events = await db.client`
      select scope, namespace, entity, record_id, kind
      from linchkit_native_record_events where scope = ${scope}
    `;
      expect([...events]).toEqual([
        { scope, namespace, entity: "invoice", record_id: "one", kind: "created" },
      ]);
    } finally {
      await db.close();
    }
  },
);
