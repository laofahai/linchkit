import type { Actor, Finding, IndustryPack, Report } from "../core";

export interface CapacityFact {
  required: boolean | null;
  supplied: boolean | null;
}
export interface Shipment {
  id: string;
  evidence: string;
  driver: CapacityFact;
  carrier: CapacityFact;
  vehicle?: CapacityFact;
}
export type ReadShipment = (actor: Actor, id: string) => Promise<Shipment | null>;

function check(label: string, fact: CapacityFact, evidence: string): Finding {
  let state: Finding["state"] = "unknown";
  if (fact.required === false) state = "not_required";
  if (fact.required === true && fact.supplied !== null)
    state = fact.supplied ? "present" : "missing";
  return { label, state, evidence };
}

export function checkDispatchReadiness(row: Shipment): Report {
  const findings = [
    check("司机", row.driver, row.evidence),
    check("承运商", row.carrier, row.evidence),
  ];
  if (row.vehicle) findings.push(check("运输车辆", row.vehicle, row.evidence));
  const summary = findings.some((finding) => finding.state === "missing")
    ? "有已知待补项"
    : findings.some((finding) => finding.state === "unknown")
      ? "部分条件待核实"
      : "已核对项目满足要求";
  return { record: row.id, summary, findings };
}

export function transportPack(read: ReadShipment): IndustryPack {
  return {
    name: "运输运单",
    version: "1",
    operations: [
      {
        name: "check_dispatch_readiness",
        title: "检查起运准备",
        description: "检查司机和承运商条件。最终起运资格由运输系统确认。",
        input: { name: "shipment", label: "运单号" },
        async inspect(actor, id) {
          const row = await read(actor, id);
          return row ? checkDispatchReadiness(row) : null;
        },
      },
    ],
  };
}
