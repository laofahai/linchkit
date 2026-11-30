import { expect, test } from "bun:test";
import { createRuntime } from "../core";
import { luyunTransportPack } from "./luyun-transport";

const authorized = {
  scope: "tenant-a",
  grants: ["check_dispatch_readiness", "read_dispatch_status"],
};

function fixture(shipment: Record<string, unknown> | null) {
  const calls: unknown[] = [];
  const request = (async (_url, requestOptions) => {
    const envelope = JSON.parse(String(requestOptions?.body));
    calls.push(envelope.params);
    const result = envelope.params.method === "authenticate" ? 41 : shipment ? [shipment] : [];
    return Response.json({ jsonrpc: "2.0", id: envelope.id, result });
  }) as typeof fetch;
  const pack = luyunTransportPack({
    organization: "tenant-a",
    connection: {
      url: "http://127.0.0.1:8069",
      database: "fixture",
      username: "reader",
      apiKey: "synthetic-test-value",
      fetch: request,
    },
  });
  return { calls, for: (actor = authorized) => createRuntime(pack, actor) };
}

test("capacity readiness uses host requirements and does not expose contact names", async () => {
  const testHost = fixture({
    name: "T-7",
    op_requires_driver: true,
    driver_id: false,
    op_requires_carrier: false,
    carrier_id: [11, "Private carrier name"],
    op_requires_vehicle: true,
    tractor_id: [12, "Private vehicle name"],
  });
  const result = await testHost.for().invoke("check_dispatch_readiness", { shipment_id: 7 });
  expect(result).toMatchObject({
    ok: true,
    report: {
      record: "T-7",
      summary: "有已知待补项",
      findings: [
        { label: "司机", state: "missing" },
        { label: "承运商", state: "not_required" },
        { label: "运输车辆", state: "present" },
      ],
    },
  });
  expect(JSON.stringify(result)).not.toContain("Private");
  expect(testHost.calls[1]).toMatchObject({
    service: "object",
    method: "execute_kw",
    args: [
      "fixture",
      41,
      "synthetic-test-value",
      "luyun.transport.shipment",
      "search_read",
      [[["id", "=", 7]]],
      { limit: 1 },
    ],
  });
});

test("reads partial and full statuses without treating a missing timestamp as confirmation", async () => {
  const time = "2026-11-20 02:00:00";
  for (const [status, observed, classification] of [
    ["allocated", false, "waiting"],
    ["partial_dispatched", time, "partial"],
    ["dispatched", time, "full"],
    ["dispatched", false, "unverified"],
    ["dispatched", "garbage", "unverified"],
    ["cancelled", time, "cancelled"],
  ] as const) {
    const testHost = fixture({ overall_status: status, actual_departure_time: observed });
    expect(await testHost.for().invoke("read_dispatch_status", { shipment_id: 7 })).toMatchObject({
      ok: true,
      report: { output: { hostStatus: status, classification } },
    });
  }
});

test("scope and invalid IDs stop before host calls, unavailable records stay unavailable", async () => {
  const testHost = fixture(null);
  expect(
    await testHost
      .for({ ...authorized, scope: "other" })
      .invoke("read_dispatch_status", { shipment_id: 7 }),
  ).toMatchObject({ error: "record_unavailable" });
  expect(await testHost.for().invoke("read_dispatch_status", { shipment_id: -1 })).toMatchObject({
    error: "invalid_input",
  });
  expect(testHost.calls).toHaveLength(0);
  expect(await testHost.for().invoke("read_dispatch_status", { shipment_id: 7 })).toMatchObject({
    error: "record_unavailable",
  });
});
