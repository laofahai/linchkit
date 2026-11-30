import { expect, test } from "bun:test";
import { composePack, type PackModule } from "../module-composition";
import { recordPackContract } from "../pack-contract";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createRecordStore } from "../storage/records";
import { createPack } from "../templates/workflow";
import { createInvestigationRunner, observation, parseInvestigationRequest } from "./investigation";
import { nativeWorkflowSource } from "./native-workflow";

const url = process.env.LINCHKIT_TEST_DATABASE_URL;
test("native investigations refuse a declared record policy without an acting principal", async () => {
  const database = createDatabase("postgres://localhost/unused");
  const {
    namespace,
    entities: [entity],
  } = createPack();
  try {
    expect(() =>
      nativeWorkflowSource(database, {
        organization: "test",
        namespace,
        entity: { ...entity, policy: { row: { kind: "tenant" } } },
      }),
    ).toThrow(/record policy/i);
  } finally {
    await database.close();
  }
});

test.skipIf(!url)(
  "a stale investigation source cannot read a newly protected installed entity",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const organization = crypto.randomUUID();
    const namespace = `policy-test-${crypto.randomUUID()}`;
    const {
      entities: [entity],
    } = createPack();
    try {
      await migrateDatabase(database);
      await createRecordStore(database).create({
        scope: organization,
        model: JSON.stringify([namespace, entity.name]),
        id: "investigation-record",
        values: { label: "Hidden material", quantity: 3 },
        initialState: { field: "status", value: "draft" },
      });
      const source = nativeWorkflowSource(database, { organization, namespace, entity });
      const query = {
        from: new Date(Date.now() - 60000).toISOString(),
        to: new Date(Date.now() + 60000).toISOString(),
        limit: 20,
      };
      const request = { organization, query, signal: new AbortController().signal };
      expect(await source.read(request)).toHaveLength(1);
      await recordPackContract(database, {
        name: namespace,
        namespace,
        version: "1",
        entities: [
          { ...entity, policy: { row: { kind: "tenant" }, fields: { quantity: { read: [] } } } },
        ],
      });
      await expect(source.read(request)).rejects.toMatchObject({ code: "source_unavailable" });
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "a stale worker cannot compare retired fields retained in the native record",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const organization = crypto.randomUUID();
    const namespace = `retention-test-${crypto.randomUUID()}`;
    const {
      entities: [entity],
    } = createPack();
    const base = { name: namespace, version: "1.0.0", entities: [entity] };
    const quality: PackModule = {
      id: "quality",
      version: "1.0.0",
      fields: [
        { entity: entity.name, fields: { score: { type: "integer", title: "Quality score" } } },
      ],
    };
    const enabled = composePack(base, [quality]);
    const enabledEntity = enabled.entities?.[0];
    if (!enabledEntity) throw new Error("Missing fixture entity");
    const records = createRecordStore(database);
    const key = { scope: organization, model: JSON.stringify([namespace, entity.name]), id: "1" };
    const query = {
      from: new Date(Date.now() - 60000).toISOString(),
      to: new Date(Date.now() + 60000).toISOString(),
      limit: 20,
    };
    const request = { organization, query, signal: new AbortController().signal };
    const staleSource = nativeWorkflowSource(database, {
      organization,
      namespace,
      entity: enabledEntity,
      compareFields: ["score"],
    });
    try {
      await migrateDatabase(database);
      await recordPackContract(database, enabled);
      await records.create({
        ...key,
        values: { label: "Material", quantity: 3, score: 40 },
        initialState: { field: "status", value: "draft" },
      });
      expect((await staleSource.read(request))[0]?.summary).toContain("Quality score");

      await recordPackContract(database, composePack(base, []));
      await expect(staleSource.read(request)).rejects.toMatchObject({ code: "source_unavailable" });
      expect((await records.read(key))?.values.score).toBe(40);

      const freshSource = nativeWorkflowSource(database, {
        organization,
        namespace,
        entity,
        compareFields: ["quantity"],
      });
      expect((await freshSource.read(request))[0]?.summary).toContain("登记数量");
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "native evidence is scoped and links a real state episode without sending business values",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const organization = crypto.randomUUID();
    const {
      namespace,
      entities: [entity],
    } = createPack();
    const model = JSON.stringify([namespace, entity.name]);
    const store = createRecordStore(database);
    const values = { label: "internal supplier name", quantity: 59123 };
    const key = { scope: organization, model, id: crypto.randomUUID() };
    const initialState = { field: "status", value: "draft" };
    try {
      await migrateDatabase(database);
      await store.create({ ...key, values, initialState });
      await store.create({ ...key, scope: "other", values, initialState });
      await store.create({ ...key, model: "unrelated", values, initialState });
      await store.create({ ...key, id: crypto.randomUUID(), values });
      await store.edit({
        ...key,
        revision: 0,
        patch: { quantity: 59124 },
        state: { field: "status", initial: "draft", expected: "draft" },
      });
      await store.transition({
        ...key,
        field: "status",
        initial: "draft",
        from: "draft",
        to: "pending",
      });
      const source = nativeWorkflowSource(database, {
        organization,
        namespace,
        entity,
        compareFields: ["quantity"],
      });
      const request = parseInvestigationRequest({
        source: "workflow",
        question: "Check activity",
        query: {
          from: new Date(Date.now() - 60000).toISOString(),
          to: new Date(Date.now() + 60000).toISOString(),
          limit: 20,
        },
      });
      const signal = new AbortController().signal;
      const records = await source.read({ organization, query: request.query, signal });
      expect(records).toHaveLength(1);
      const record = records[0];
      if (!record) throw new Error("Missing snapshot");
      expect(record.recordRef).toEqual({ reader: "read_material", id: key.id });
      expect(record.summary).toContain("待审批");
      expect(record.summary).toContain("登记数量与建单时不同");
      expect(record.summary).not.toContain(values.label);
      expect(record.summary).not.toContain("5912");
      const run = createInvestigationRunner(new Map([["workflow", source]]), {
        async analyze({ observations }) {
          expect(observations[0]).not.toHaveProperty("recordRef");
          return { status: "finding", summary: "Found", evidenceIds: [record.id] };
        },
      });
      expect((await run(organization, request, signal)).evidence).toEqual([...records]);
      expect(
        await source.read({
          organization,
          query: {
            ...request.query,
            to: new Date(Date.parse(record.occurredAt) - 1).toISOString(),
          },
          signal,
        }),
      ).toHaveLength(0);
      await expect(
        source.read({ organization: "other", query: request.query, signal }),
      ).rejects.toMatchObject({ code: "source_unavailable" });
      expect(
        observation.safeParse({
          ...record,
          recordRef: { reader: "https://example.test", id: key.id },
        }).success,
      ).toBe(false);
    } finally {
      await database.close();
    }
  },
);
