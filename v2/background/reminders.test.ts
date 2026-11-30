import { expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { createRuntime } from "../core";
import { entityOperations } from "../entities";
import { installedPack } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import { nativeRecords } from "../storage/schema";
import { createPack } from "../templates/workflow";
import { getReminders } from "./reminders";

const url = process.env.LINCHKIT_TEST_DATABASE_URL;
test.skipIf(!url)(
  "work reminders use actual state entry time and one identity per eligible episode",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    const scope = crypto.randomUUID();
    try {
      await migrateDatabase(db);
      const pack = await installedPack(
        db,
        Bun.fileURLToPath(new URL("../templates/workflow.ts", import.meta.url)),
      );
      const enabled = {
        ...pack,
        configuration: pack.configuration?.map((c) => ({ ...c, initial: 24 })),
      };
      const actor = {
        scope,
        grants: ["create_material", "submit_material", "approve_material", "read_material"],
      };
      const runtime = createRuntime(pack, actor);
      const created = await runtime.invoke("create_material", {
        label: "Waiting item",
        quantity: 5,
      });
      if (!created.ok) throw new Error("Record was not created");
      const id = created.report.record;
      const recordKey = and(eq(nativeRecords.scope, scope), eq(nativeRecords.id, id));
      // Historical fixtures establish independent record creation and state-entry times.
      await db.orm
        .update(nativeRecords)
        .set({ createdAt: sql`current_timestamp - interval '48 hours'` })
        .where(recordKey);
      expect((await runtime.invoke("submit_material", { id })).ok).toBe(true);
      expect(await getReminders(db, enabled, actor)).toEqual([]);
      await db.orm
        .update(nativeRecords)
        .set({ stateEnteredAt: sql`current_timestamp - interval '25 hours'` })
        .where(recordKey);
      expect(await getReminders(db, pack, actor)).toEqual([]);
      const first = await getReminders(db, enabled, actor);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        title: "Waiting item",
        stateLabel: "待审批",
        recordId: id,
        hours: 24,
      });
      expect(await getReminders(db, enabled, actor)).toEqual(first);
      const {
        namespace,
        entities: [entity],
      } = createPack();
      const protectedOperations = entityOperations(
        { ...entity, policy: { row: { kind: "owner" } } },
        {
          namespace,
          records: createRecordStore(db),
          hostFor: () => undefined,
        },
      );
      expect(
        await getReminders(db, { ...enabled, operations: protectedOperations }, actor),
      ).toEqual([]);
      expect(await getReminders(db, enabled, { ...actor, scope: crypto.randomUUID() })).toEqual([]);
      expect(await getReminders(db, enabled, { ...actor, grants: [] })).toEqual([]);
      expect((await runtime.invoke("approve_material", { id })).ok).toBe(true);
      expect(await getReminders(db, enabled, actor)).toEqual([]);
    } finally {
      await db.close();
    }
  },
);
