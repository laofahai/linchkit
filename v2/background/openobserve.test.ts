import { expect, test } from "bun:test";
import { parseInvestigationRequest } from "./investigation";
import { openObserveSource } from "./openobserve";

const config = {
  endpoint: "https://observations.example.test/monitor",
  openObserveOrganization: "metrics",
  organization: "org-a",
  stream: "dispatch_summary",
  idField: "dispatch_id",
  summaryField: "summary",
  streamScope: { kind: "tenant_field" as const, field: "tenant", value: "host-org-a" },
};
const { query } = parseInvestigationRequest({
  question: "Check delays",
  source: "openobserve",
  query: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z", limit: 2 },
});
const startMicros = Date.parse(query.from) * 1000;
const endMicros = Date.parse(query.to) * 1000;
const signal = new AbortController().signal;
const hit = {
  lk_timestamp: Date.parse("2025-01-01T13:00:00.001Z") * 1000 + 10,
  lk_evidence: "obs-1",
  lk_summary: "Average dispatch between 13:00 and 13:10 rose.",
  lk_tenant: "host-org-a",
};

test("OpenObserve projects configured evidence and rejects other organizations before fetching", async () => {
  let calls = 0;
  const source = openObserveSource(config, "Bearer test-read-only", async (url, init) => {
    calls++;
    expect(url.toString()).toBe(
      "https://observations.example.test/monitor/api/metrics/_search?type=logs",
    );
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-read-only");
    expect(init.signal).toBe(signal);
    const body = JSON.parse(String(init.body));
    expect(body.query).toMatchObject({
      start_time: startMicros,
      end_time: endMicros,
      from: 0,
      size: 2,
    });
    expect(body.query.sql).toBe(
      'SELECT "_timestamp" AS lk_timestamp, "dispatch_id" AS lk_evidence, "summary" AS lk_summary, ' +
        `"tenant" AS lk_tenant FROM "dispatch_summary" WHERE "_timestamp" >= ${startMicros} ` +
        `AND "_timestamp" < ${endMicros} AND "tenant" = 'host-org-a' ORDER BY "_timestamp" DESC LIMIT 2`,
    );
    return Response.json({ hits: [{ ...hit, private_field: "unprojected" }] });
  });
  await expect(source.read({ organization: "org-b", query, signal })).rejects.toMatchObject({
    code: "source_unavailable",
  });
  expect(calls).toBe(0);
  await expect(source.read({ organization: "org-a", query, signal })).resolves.toEqual([
    {
      id: "obs-1",
      occurredAt: "2025-01-01T13:00:00.001Z",
      summary: hit.lk_summary,
      reference: "openobserve:metrics/dispatch_summary#obs-1",
    },
  ]);
  expect(calls).toBe(1);
});

test("OpenObserve discards out-of-window, cross-tenant, partial and oversized responses", async () => {
  for (const response of [
    { hits: [{ ...hit, lk_timestamp: endMicros }] },
    { hits: [{ ...hit, lk_tenant: "host-org-b" }] },
    { hits: [hit], is_partial: true },
    { hits: [hit, hit, hit] },
    { hits: [{ ...hit, lk_summary: "x".repeat(520 * 1024) }] },
  ]) {
    const source = openObserveSource(config, "Bearer test-read-only", async () =>
      Response.json(response),
    );
    await expect(source.read({ organization: "org-a", query, signal })).rejects.toMatchObject({
      code: "invalid_evidence",
    });
  }
  expect(() =>
    openObserveSource({ ...config, idField: "invalid identifier" }, "Bearer test-read-only"),
  ).toThrow();
});
