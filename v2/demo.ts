import { type Actor, createRuntime } from "./core";
import { saveReviewOperations } from "./packs/save-review";
import { type Shipment, transportPack } from "./packs/transport";

const rows: Array<Shipment & { scope: string }> = [
  {
    id: "DEMO-001",
    scope: "local",
    evidence: "合成快照 A · v1",
    driver: { required: true, supplied: false },
    carrier: { required: null, supplied: null },
  },
  {
    id: "DEMO-002",
    scope: "local",
    evidence: "合成快照 B · v1",
    driver: { required: false, supplied: null },
    carrier: { required: true, supplied: true },
  },
  {
    id: "DEMO-003",
    scope: "other",
    evidence: "其他组织的合成快照",
    driver: { required: true, supplied: true },
    carrier: { required: true, supplied: true },
  },
];
const transport = transportPack(
  async (actor, id) => rows.find((row) => row.scope === actor.scope && row.id === id) ?? null,
);
const storage =
  process.env.LINCHKIT_TRIAL_DIR ??
  Bun.fileURLToPath(new URL("../.linchkit/v2-trial/", import.meta.url));
export const demoPack = {
  ...transport,
  operations: [...transport.operations, ...saveReviewOperations(storage)],
};
export const demoActor: Actor = {
  scope: "local",
  grants: demoPack.operations.map((op) => op.name),
};
export const runtime = createRuntime(demoPack, demoActor);
