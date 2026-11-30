import { expect, test } from "bun:test";
import { type Actor, createRuntime } from "../core";
import { createHostRecordAction } from "./actions";
import { odooRecordAction } from "./odoo";

const actor: Actor = {
  kind: "agent",
  id: "delegation",
  principalId: "writer",
  scope: "north",
  grants: ["archive_category"],
};

function fixture(actionResult?: unknown) {
  const calls: { user: unknown; method: string; args: unknown }[] = [];
  let failAt = "";
  let refuse = false;
  let read: unknown = [{ id: 7, active: false }];
  const action = odooRecordAction({
    url: "http://localhost",
    database: "test",
    model: "res.partner.category",
    method: "action_archive",
    verify: { field: "active", equals: false },
    credentials({ principalId }) {
      return principalId === "writer" ? { username: "odoo-writer", apiKey: "test" } : undefined;
    },
    async fetch(_url, init) {
      const { id, params } = JSON.parse(String(init.body));
      const [, user, , , method, args] = params.args;
      const name = params.method === "authenticate" ? "authenticate" : method;
      calls.push({ method: name, user, args });
      if (failAt === name) throw new Error("remote disconnected");
      if (name === "action_archive" && refuse)
        return Response.json({ id, error: { data: { name: "odoo.exceptions.AccessError" } } });
      if (name === "action_archive")
        return Response.json({ id, jsonrpc: "2.0", result: actionResult });
      return Response.json({
        id,
        result: name === "authenticate" ? 71 : name === "read" ? read : true,
      });
    },
  });
  const operation = createHostRecordAction({
    name: "archive_category",
    title: "归档客户分类",
    description: "归档并核实",
    verifiedSummary: "客户分类已归档",
    binding: "archive",
    environment: { hostAction: () => (scope) => (scope === "north" ? action : undefined) },
  });
  const pack = { name: "archive", version: "1", operations: [operation] };
  return {
    calls,
    fail(method: string) {
      failAt = method;
    },
    deny() {
      refuse = true;
    },
    returnRead(row: unknown) {
      read = row;
    },
    invoke(input: unknown = { id: 7 }, user: Actor = actor) {
      return createRuntime(pack, user).invoke("archive_category", input);
    },
  };
}

test("host action grants, actor mapping and scope are checked before any host request", async () => {
  const f = fixture();
  for (const override of [
    { scope: "south" },
    { principalId: "other" },
    { id: undefined },
    { kind: undefined },
    { principalId: undefined },
  ])
    expect(await f.invoke({ id: 7 }, { ...actor, ...override })).toMatchObject({
      error: "host_access_denied",
    });
  expect(await f.invoke({ id: 7 }, { ...actor, grants: [] })).toMatchObject({
    error: "operation_unavailable",
  });
  expect(await f.invoke({ id: 7, method: "write" })).toMatchObject({ error: "invalid_input" });
  expect(f.calls).toHaveLength(0);
});

test("host write and read-back use one authenticated host principal and return the observed business fact", async () => {
  const f = fixture();
  expect(await f.invoke()).toMatchObject({
    ok: true,
    report: {
      summary: "客户分类已归档",
      output: { id: 7, verified: true },
      findings: [{ evidence: "res.partner.category #7 · active = false" }],
    },
  });
  expect(f.calls).toEqual([
    { method: "authenticate", user: "odoo-writer", args: undefined },
    { method: "action_archive", user: 71, args: [[7]] },
    { method: "read", user: 71, args: [[7]] },
  ]);
});

test("Odoo confirmation wizard cannot be verified against an already matching record", async () => {
  const f = fixture({
    type: "ir.actions.act_window",
    name: "Confirm archive",
    res_model: "archive.confirm.wizard",
    views: [[false, "form"]],
    target: "new",
    context: { default_category_id: 7 },
  });

  expect(await f.invoke()).toEqual({ ok: false, error: "host_outcome_unverified" });
  expect(f.calls.map((call) => call.method)).toEqual(["authenticate", "action_archive"]);
});

test("Odoo readback follows ordinary acknowledgments and a close-window result", async () => {
  for (const result of [true, false, null, { type: "ir.actions.act_window_close" }]) {
    const f = fixture(result);
    expect(await f.invoke()).toMatchObject({ ok: true, report: { output: { verified: true } } });

    const mismatch = fixture(result);
    mismatch.returnRead([{ id: 7, active: true }]);
    expect(await mismatch.invoke()).toEqual({ ok: false, error: "host_outcome_unverified" });
  }
});

test("unsupported Odoo method results cannot certify completion", async () => {
  for (const result of [
    { type: "ir.actions.client", name: "Confirm archive", tag: "confirm_archive" },
    { status: "accepted" },
    81,
    "confirm_archive",
  ]) {
    const f = fixture(result);
    expect(await f.invoke()).toEqual({ ok: false, error: "host_outcome_unverified" });
    expect(f.calls.map((call) => call.method)).toEqual(["authenticate", "action_archive"]);
  }
});

test("unknown outcome and failed readback cannot generate a success or replay the write", async () => {
  for (const method of ["authenticate", "action_archive", "read"]) {
    const f = fixture();
    f.fail(method);
    expect(await f.invoke()).toMatchObject({
      error: method === "authenticate" ? "host_unavailable" : "host_outcome_unverified",
    });
    expect(f.calls.filter((c) => c.method === "action_archive")).toHaveLength(
      method === "authenticate" ? 0 : 1,
    );
  }
  const denied = fixture();
  denied.deny();
  expect(await denied.invoke()).toMatchObject({ error: "host_access_denied" });
  expect(denied.calls.map((c) => c.method)).toEqual(["authenticate", "action_archive"]);
  for (const observed of [[{ id: 8, active: false }], [{ id: 7, active: true }], [], [{ id: 7 }]]) {
    const f = fixture();
    f.returnRead(observed);
    expect(await f.invoke()).toMatchObject({ error: "host_outcome_unverified" });
  }
});
