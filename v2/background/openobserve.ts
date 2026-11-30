import { z } from "zod";
import {
  InvestigationError,
  type ObservationSource,
  parseInvestigationRequest,
} from "./investigation";

const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,127}$/);
const slug = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:@-]{0,127}$/);
const sourceConfig = z.strictObject({
  endpoint: z.url(),
  openObserveOrganization: slug,
  organization: z.string().min(1).max(200),
  stream: identifier,
  idField: identifier,
  summaryField: identifier,
  streamScope: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("dedicated") }),
    z.strictObject({ kind: z.literal("tenant_field"), field: identifier, value: slug }),
  ]),
});

type SourceConfig = z.infer<typeof sourceConfig>;
type SearchFetch = (url: URL, init: RequestInit) => Promise<Response>;
const hit = z.object({
  lk_timestamp: z.number().int().positive(),
  lk_evidence: z.union([z.string().trim().min(1).max(120), z.number().int()]),
  lk_summary: z.string().trim().min(1),
  lk_tenant: z.string().optional(),
});
const results = z.object({
  hits: z.array(hit).max(100),
  is_partial: z.boolean().optional(),
});
const searchResponse = z.union([
  results,
  z.object({ code: z.literal(200), data: results }).transform(({ data }) => data),
]);

function parseSettings(raw: string | undefined, authorization: string | undefined) {
  if (!raw && !authorization) return null;
  try {
    const config = sourceConfig.parse(JSON.parse(raw ?? ""));
    if (!authorization || !/^(?:Basic|Bearer) \S+$/.test(authorization)) throw new Error();
    return { config, authorization };
  } catch {
    throw new Error("Invalid LINCHKIT_OPENOBSERVE_SOURCE or LINCHKIT_OPENOBSERVE_AUTHORIZATION");
  }
}

export function configuredOpenObserveSource(
  raw: string | undefined,
  authorization: string | undefined,
): ObservationSource | null {
  const settings = parseSettings(raw, authorization);
  return settings ? openObserveSource(settings.config, settings.authorization) : null;
}

async function readLimitedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new InvestigationError("invalid_evidence");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 512 * 1024) throw new InvestigationError("invalid_evidence");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join(""));
  } catch {
    await reader.cancel().catch(() => {});
    throw new InvestigationError("invalid_evidence");
  } finally {
    reader.releaseLock();
  }
}

export function openObserveSource(
  input: SourceConfig,
  authorization: string,
  search: SearchFetch = fetch,
): ObservationSource {
  const config = sourceConfig.parse(input);
  const base = new URL(config.endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("Invalid OpenObserve endpoint");
  }
  if (!/^(?:Basic|Bearer) \S+$/.test(authorization))
    throw new Error("Invalid OpenObserve authorization");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const endpoint = new URL(
    `api/${encodeURIComponent(config.openObserveOrganization)}/_search`,
    base,
  );
  endpoint.searchParams.set("type", "logs");

  const scope = config.streamScope.kind === "tenant_field" ? config.streamScope : null;
  // Identifiers and the configured tenant slug were validated above. Callers supply only a time window and count.
  const select = [
    '"_timestamp" AS lk_timestamp',
    `"${config.idField}" AS lk_evidence`,
    `"${config.summaryField}" AS lk_summary`,
    ...(scope ? [`"${scope.field}" AS lk_tenant`] : []),
  ].join(", ");
  const tenantPredicate = scope ? ` AND "${scope.field}" = '${scope.value}'` : "";

  return {
    async read({ organization, query, signal }) {
      if (organization !== config.organization) throw new InvestigationError("source_unavailable");
      const { from, to, limit } = parseInvestigationRequest({
        question: "Retrieve evidence",
        source: "openobserve",
        query,
      }).query;
      const start = Date.parse(from) * 1000;
      const end = Date.parse(to) * 1000;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0) {
        throw new InvestigationError("invalid_evidence");
      }
      const sql =
        `SELECT ${select} FROM "${config.stream}" WHERE "_timestamp" >= ${start} ` +
        `AND "_timestamp" < ${end}${tenantPredicate} ORDER BY "_timestamp" DESC LIMIT ${limit}`;
      signal.throwIfAborted();
      const response = await search(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { authorization, "content-type": "application/json" },
        signal,
        body: JSON.stringify({
          query: { sql, start_time: start, end_time: end, from: 0, size: limit },
          search_type: "other",
          timeout: 30,
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new InvestigationError("source_unavailable");
      }
      const result = searchResponse.safeParse(await readLimitedJson(response));
      if (
        !result.success ||
        result.data.is_partial ||
        result.data.hits.length > limit ||
        result.data.hits.some(
          (row) =>
            row.lk_timestamp < start ||
            row.lk_timestamp >= end ||
            (scope !== null && row.lk_tenant !== scope.value),
        )
      ) {
        throw new InvestigationError("invalid_evidence");
      }
      return result.data.hits.map((row) => ({
        id: String(row.lk_evidence),
        occurredAt: new Date(Math.floor(row.lk_timestamp / 1000)).toISOString(),
        summary: row.lk_summary.slice(0, 800),
        reference: `openobserve:${config.openObserveOrganization}/${config.stream}#${row.lk_evidence}`,
      }));
    },
  };
}
