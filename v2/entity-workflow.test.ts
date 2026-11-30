import { expect, test } from "bun:test";
import { webHandler } from "./adapters/http";
import { createRuntime } from "./core";
import { type EntityDefinition, type EntityWorkflow, entityOperations } from "./entities";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";
import { createRecordStore } from "./storage/records";
import { nativeRecords } from "./storage/schema";

const workflow: EntityWorkflow = {
  field: "status",
  title: "Status",
  initial: "Draft",
  states: ["Draft", "Submitted", "Approved"],
  transitions: [
    { name: "submit_order", title: "Submit", from: "Draft", to: "Submitted" },
    {
      name: "approve_order",
      title: "Approve",
      from: "Submitted",
      to: "Approved",
      requiresHuman: true,
    },
  ],
};
const entity: EntityDefinition = {
  name: "order",
  title: "Order",
  source: { kind: "native" },
  fields: { label: { type: "string", title: "Label", required: true } },
  workflow,
};

test("workflow declaration rejects unknown states and collisions with fields and actions", async () => {
  const db = createDatabase("postgres://localhost/unused");
  try {
    const env = { namespace: "orders", records: createRecordStore(db), hostFor: () => undefined };
    const compile = (patch: Partial<EntityWorkflow>) =>
      entityOperations({ ...entity, workflow: { ...workflow, ...patch } }, env);
    for (const patch of [
      { field: "id" },
      { field: "label" },
      { states: ["Draft", "Draft"] },
      { initial: "unknown" },
      { transitions: [{ name: "read_order", title: "Read", from: "Draft", to: "Submitted" }] },
      { transitions: [...workflow.transitions, ...workflow.transitions] },
      { transitions: [{ name: "act", title: "Act", from: "Draft", to: "unknown" }] },
    ])
      expect(() => compile(patch)).toThrow();
    expect(() =>
      entityOperations({ ...entity, source: { kind: "host", mapping: { label: "name" } } }, env),
    ).toThrow();
  } finally {
    await db.close();
  }
});

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!url)(
  "generated workflow actions enforce roles, preserve initial state and reject incompatible historical rows",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    const scope = crypto.randomUUID();
    try {
      await migrateDatabase(db);
      const records = createRecordStore(db);
      const env = { namespace: "orders", records, hostFor: () => undefined };
      const operations = entityOperations(entity, env);
      const pack = { name: "Orders", version: "1", operations };
      const grants = operations.map((op) => op.name);
      const human = createRuntime(pack, { scope, kind: "session", grants });
      const agent = createRuntime(pack, { scope, kind: "agent", grants });
      expect(agent.catalog.map((op) => op.name)).not.toContain("approve_order");
      expect(await agent.invoke("approve_order", { id: "any" })).toMatchObject({
        error: "operation_unavailable",
      });
      expect(
        await human.invoke("create_order", { label: "Sample", status: "Approved" }),
      ).toMatchObject({ error: "invalid_input" });
      const created = await human.invoke("create_order", { label: "Sample", request_key: "abc" });
      if (!created.ok) throw new Error("Expected a new order");
      const input = { id: created.report.record };
      expect(created.report.output).toMatchObject({ status: "Draft" });
      const http = webHandler(human);
      expect(
        human.catalog.filter((op) => op.annotations?.readOnlyHint).map((op) => op.name),
      ).toEqual(["read_order"]);
      const direct = await http(
        new Request(`http://localhost/api/views/read_order?id=${input.id}`),
      );
      expect(await direct.json()).toMatchObject({
        report: { output: { label: "Sample", status: "Draft" } },
      });
      for (const action of ["create_order", "approve_order", "submit_order"]) {
        expect(
          (await http(new Request(`http://localhost/api/views/${action}?id=${input.id}`))).status,
        ).toBe(404);
      }
      const unauthorized = webHandler(createRuntime(pack, { scope, grants: ["submit_order"] }));
      expect(
        (await unauthorized(new Request(`http://localhost/api/views/read_order?id=${input.id}`)))
          .status,
      ).toBe(404);
      const wrong = await http(
        new Request("http://localhost/api/actions/approve_order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }),
      );
      expect(wrong.status).toBe(409);
      expect(await wrong.json()).toMatchObject({ error: "invalid_transition" });
      expect(await agent.invoke("submit_order", input)).toMatchObject({
        report: { output: { status: "Submitted" } },
      });
      expect(await human.invoke("approve_order", input)).toMatchObject({
        report: { output: { status: "Approved" } },
      });
      expect(
        await human.invoke("create_order", { label: "Sample", request_key: "abc" }),
      ).toMatchObject({ report: { record: input.id, output: { status: "Approved" } } });
      expect(await human.invoke("approve_order", input)).toMatchObject({
        error: "invalid_transition",
      });
      // Records created by a previous application version.
      const key = { scope, model: JSON.stringify(["orders", "order"]) };
      await records.create({ ...key, id: "legacy", values: { label: "old" } });
      expect(await human.invoke("submit_order", { id: "legacy" })).toMatchObject({
        report: { output: { status: "Submitted" } },
      });
      await records.create({ ...key, id: "retired", values: { label: "old", status: "Archived" } });
      expect(await human.invoke("read_order", { id: "retired" })).toMatchObject({
        error: "invalid_output",
      });
      expect(await human.invoke("submit_order", { id: "retired" })).toMatchObject({
        error: "invalid_output",
      });
      expect((await records.read({ ...key, id: "retired" }))?.values.status).toBe("Archived");
    } finally {
      await db.close();
    }
  },
);

test.skipIf(!url)("editing a returned record checks state and revision atomically", async () => {
  if (!url) throw new Error("Dedicated database required");
  const db = createDatabase(url);
  const scope = crypto.randomUUID();
  try {
    await migrateDatabase(db);
    const env = { namespace: "editable", records: createRecordStore(db), hostFor: () => undefined };
    const operations = entityOperations(
      {
        ...entity,
        workflow: {
          ...workflow,
          edit: { name: "amend_order", title: "Amend", states: ["Draft"] },
          transitions: [
            ...workflow.transitions,
            { name: "return_order", title: "Return", from: "Submitted", to: "Draft" },
          ],
        },
      },
      env,
    );
    const runtime = createRuntime(
      { name: "editable", version: "1", operations },
      { scope, grants: operations.map((o) => o.name) },
    );
    const created = await runtime.invoke("create_order", { label: "old", request_key: "retry" });
    if (!created.ok) throw new Error("Creation failed");
    const id = created.report.record;
    expect(created.report.output).toMatchObject({ revision: 0 });
    const edit = (args: Record<string, unknown>) => runtime.invoke("amend_order", { id, ...args });
    expect(await edit({ revision: 0 })).toMatchObject({ error: "invalid_input" });
    expect(await edit({ revision: 0, status: "Approved" })).toMatchObject({
      error: "invalid_input",
    });
    const attempts = await Promise.all(
      ["new A", "new B"].map((label) => edit({ revision: 0, label })),
    );
    expect(attempts.filter((r) => r.ok)).toHaveLength(1);
    expect(attempts.filter((r) => !r.ok && r.error === "record_stale")).toHaveLength(1);
    const submit = await runtime.invoke("submit_order", { id });
    expect(submit).toMatchObject({
      ok: true,
      report: { output: { revision: 2, status: "Submitted" } },
    });
    expect(await edit({ revision: 2, label: "illegal" })).toMatchObject({
      error: "invalid_transition",
    });
    expect(await runtime.invoke("return_order", { id })).toMatchObject({
      ok: true,
      report: { output: { revision: 3, status: "Draft" } },
    });
    expect(await edit({ revision: 1, label: "stale" })).toMatchObject({ error: "record_stale" });
    expect(await edit({ revision: 3, label: "corrected" })).toMatchObject({
      ok: true,
      report: { output: { revision: 4, label: "corrected" } },
    });
    expect(
      await runtime.invoke("create_order", { label: "old", request_key: "retry" }),
    ).toMatchObject({ ok: true, report: { output: { revision: 4, label: "corrected" } } });
    expect(await runtime.invoke("submit_order", { id })).toMatchObject({
      ok: true,
      report: { output: { revision: 5, label: "corrected", status: "Submitted" } },
    });
    expect(await runtime.invoke("read_order", { id })).toMatchObject({
      report: {
        creationDifferences: [{ field: "label", title: "Label", before: "old", now: "corrected" }],
      },
    });
    // The approval screen captured revision 2 before return, correction and resubmission.
    const approve = (input: Record<string, unknown>) =>
      runtime.invoke("approve_order", { id, ...input });
    expect(await approve({ revision: 2 })).toEqual({ ok: false, error: "record_stale" });
    for (const revision of [undefined, -1, 1.5])
      expect(await approve(revision === undefined ? {} : { revision })).toEqual({
        ok: false,
        error: "invalid_input",
      });
    expect(await runtime.invoke("read_order", { id })).toMatchObject({
      report: { output: { revision: 5, status: "Submitted", label: "corrected" } },
    });
    expect(await approve({ revision: 5 })).toMatchObject({
      ok: true,
      report: { output: { revision: 6, status: "Approved" } },
    });
    expect(await approve({ revision: 5 })).toEqual({ ok: false, error: "record_stale" });
    expect(await approve({ revision: 6 })).toEqual({ ok: false, error: "invalid_transition" });
    const legacyId = crypto.randomUUID();
    await db.orm.insert(nativeRecords).values({
      scope,
      model: JSON.stringify(["editable", "order"]),
      id: legacyId,
      values: { label: "unknown baseline" },
    });
    expect(
      (await runtime.invoke("amend_order", { id: legacyId, revision: 0, label: "changed" })).ok,
    ).toBe(true);
    const legacyRead = await runtime.invoke("read_order", { id: legacyId });
    if (!legacyRead.ok) throw new Error("Expected historical record");
    expect(legacyRead.report).not.toHaveProperty("creationDifferences");
  } finally {
    await db.close();
  }
});
