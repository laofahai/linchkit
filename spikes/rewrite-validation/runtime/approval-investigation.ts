import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadInvestigationProviders } from "../../../v2/background/extensions";
import {
  createInvestigationRunner,
  type Observation,
  parseInvestigationRequest,
} from "../../../v2/background/investigation";

const request = parseInvestigationRequest({
  source: "synthetic-approvals",
  question:
    "请检查这批入库业务记录，是否存在值得业务负责人进一步调查的反复现象？请归纳记录中可以核实的事实。",
  query: { from: "2026-11-01T00:00:00.000Z", to: "2026-11-19T00:00:00.000Z", limit: 12 },
});
const observations: Observation[] = [2, 32, 1, 29, 3, 37, 2, 35, 3, 31, 1, 33].map(
  (hours, index) => {
    const submitted = new Date(Date.UTC(2026, 10, 1 + Math.floor(index / 2), 9));
    const reviewed = new Date(submitted.getTime() + hours * 3600000);
    return {
      id: `inbound-${101 + index}`,
      occurredAt: reviewed.toISOString(),
      summary: `物料入库，标准优先级，审批组 ${index % 2 === 0 ? "A2" : "C7"}，提交 ${submitted.toISOString()}，首次审批 ${reviewed.toISOString()}，首次审批前系统提醒次数 0，最终已批准。`,
    };
  },
);

const providers = await loadInvestigationProviders(
  fileURLToPath(new URL("./codex-investigation.ts", import.meta.url)),
);
assert.ok(providers.agent);
const run = createInvestigationRunner(
  new Map([
    [
      request.source,
      {
        async read() {
          return observations;
        },
      },
    ],
  ]),
  providers.agent,
);
const result = await run("synthetic-approval-review", request, AbortSignal.timeout(90000));
assert.equal(result.status, "finding");
assert.ok(result.evidence.filter((e) => e.summary.includes("C7")).length >= 2);
const path = join(await mkdtemp(join(tmpdir(), "linchkit-approval-finding-")), "result.json");
await writeFile(path, JSON.stringify({ request, result }, null, 2), { mode: 0o600 });
console.log(
  JSON.stringify({
    path,
    status: result.status,
    summary: result.summary,
    cited: result.evidence.length,
  }),
);
