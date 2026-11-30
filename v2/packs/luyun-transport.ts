import { configuredOdoo, type OdooConnection, odooReader } from "../connectors/odoo";
import type { ActionSchema, Actor, IndustryPack } from "../core";
import { type CapacityFact, checkDispatchReadiness } from "./transport";

const shipmentInput: ActionSchema = {
  type: "object",
  properties: { shipment_id: { type: "integer", title: "Odoo 运单记录 ID", minimum: 1 } },
  required: ["shipment_id"],
  additionalProperties: false,
};

const stateLabels = {
  draft: ["waiting", "草稿"],
  allocated: ["waiting", "已配载，待起运"],
  partial_dispatched: ["partial", "部分明细已起运"],
  dispatched: ["full", "整单已起运"],
  partial_delivered: ["partial_delivery", "部分明细已送达"],
  delivered: ["delivered", "整单已送达"],
  cancelled: ["cancelled", "运单已取消"],
} as const;

export function luyunTransportPack(options: {
  organization: string;
  connection: OdooConnection & { fetch?: typeof fetch };
}): IndustryPack {
  const model = "luyun.transport.shipment";
  const host = odooReader({
    ...options.connection,
    model,
    allowedFields: [
      "name",
      "overall_status",
      "actual_departure_time",
      "op_requires_driver",
      "driver_id",
      "op_requires_carrier",
      "carrier_id",
      "op_requires_vehicle",
      "tractor_id",
    ],
  });
  const read = async (actor: Actor, id: number) => {
    if (actor.scope !== options.organization) return null;
    const shipment = await host.read(id);
    if (!shipment) return null;
    return {
      shipment,
      record: typeof shipment.name === "string" && shipment.name ? shipment.name : String(id),
      evidence: `Odoo · ${model} #${id}`,
    };
  };
  return {
    name: "陆运管家 · 运单起运",
    version: "1",
    operations: [
      {
        name: "check_dispatch_readiness",
        title: "检查起运所需运力",
        description: "从 Odoo 核对司机、承运商和车辆要求。实际起运资格由 Odoo 确认。",
        inputSchema: shipmentInput,
        async execute(actor, input) {
          const result = await read(actor, Number(input.shipment_id));
          if (!result) return null;
          const { shipment, record, evidence } = result;
          return checkDispatchReadiness({
            id: record,
            evidence,
            driver: capacity(shipment.op_requires_driver, shipment.driver_id),
            carrier: capacity(shipment.op_requires_carrier, shipment.carrier_id),
            vehicle: capacity(shipment.op_requires_vehicle, shipment.tractor_id),
          });
        },
      },
      {
        name: "read_dispatch_status",
        title: "查看运单的实际起运状态",
        description: "读取 Odoo 汇总状态和起运时间，区分部分起运与整单起运。",
        inputSchema: shipmentInput,
        async execute(actor, input) {
          const result = await read(actor, Number(input.shipment_id));
          if (!result) return null;
          const { shipment, record, evidence } = result;
          const { overall_status: status, actual_departure_time: time } = shipment;
          const hostStatus =
            typeof status === "string" && Object.hasOwn(stateLabels, status)
              ? (status as keyof typeof stateLabels)
              : null;
          const [state, label] = hostStatus
            ? stateLabels[hostStatus]
            : ["unverified", "起运状态待核实"];
          const departureTime = odooUtcDate(time);
          const needsDeparture = state === "partial" || state === "full";
          const classification = needsDeparture && !departureTime ? "unverified" : state;
          const summary =
            needsDeparture && !departureTime ? `Odoo 标记${label}，起运时间待核实` : label;
          return {
            record,
            summary,
            findings: [
              { label, state: hostStatus ? "observed" : "unknown", evidence },
              {
                label: departureTime ? `实际起运时间 ${time} UTC` : "实际起运时间",
                state: departureTime ? "observed" : "unknown",
                evidence,
              },
            ],
            output: { hostStatus, classification, departureTime },
          };
        },
      },
    ],
  };
}

function capacity(requirement: unknown, relation: unknown): CapacityFact {
  const required = typeof requirement === "boolean" ? requirement : null;
  const supplied =
    relation === false
      ? false
      : Array.isArray(relation) && Number.isSafeInteger(relation[0]) && relation[0] > 0
        ? true
        : null;
  return { required, supplied };
}

// Datetimes returned by the Odoo external model API represent UTC.
function odooUtcDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value))
    return null;
  const iso = `${value.replace(" ", "T")}.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso ? iso : null;
}

export function createPack() {
  return luyunTransportPack(configuredOdoo());
}
