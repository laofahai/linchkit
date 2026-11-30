import { expect, test } from "bun:test";
import type { IndustryPack, Operation } from "../core";
import { installPackFactory } from "../installed";
import { createDatabase } from "../storage/database";
import { bindFlows, type FlowDefinition } from "./definition";

const field = { type: "string", title: "Name", minLength: 1 } as const;
const inputSchema = {
  type: "object",
  properties: { name: field },
  required: ["name"],
  additionalProperties: false,
} as const;
const flow = {
  name: "receive",
  title: "Receive",
  description: "Record and finish a receiving request.",
  inputSchema,
  steps: [
    { action: "record_item", input: { name: { from: "name" } } },
    { action: "finish_item", input: { name: { from: "name" } } },
  ],
} satisfies FlowDefinition;
const operation = (name: string): Operation => ({
  name,
  title: name,
  description: name,
  inputSchema,
  async execute() {
    return { record: "item", summary: "Done", findings: [] };
  },
});
const pack: IndustryPack = {
  name: "Contract version fixture",
  version: "1",
  operations: [operation("record_item"), operation("finish_item")],
};
const optedIn = { ...flow, contractVersion: "receiving-v1" };
const signature = (definition: FlowDefinition, model = pack) =>
  bindFlows([definition], model)[0]?.signature;

test("flows stay pinned to the pack version unless they declare a stable contract", () => {
  const next = { ...pack, version: "2" };
  expect(signature(flow, next)).not.toBe(signature(flow));
  expect(signature(optedIn, next)).toBe(signature(optedIn));
  expect(signature(optedIn)).not.toBe(signature(flow));
});

test("stable flow contract tokens must be nonempty bounded identifiers", () => {
  for (const contractVersion of ["", " ", "v 1", "x".repeat(65), 1, null]) {
    expect(() => signature({ ...flow, contractVersion } as unknown as FlowDefinition)).toThrow(
      /contract version/i,
    );
  }
  expect(signature({ ...flow, contractVersion: "v1.0_compatible-2" })).toBeString();
});

test("a stable token cannot hide a referenced operation or flow contract change", () => {
  const initial = signature(optedIn);
  const changedOperations: Operation[] = [
    { ...operation("finish_item"), requiresHuman: true },
    {
      ...operation("finish_item"),
      inputSchema: { ...inputSchema, properties: { name: { ...field, minLength: 2 } } },
    },
    {
      ...operation("finish_item"),
      outputSchema: inputSchema,
    },
  ];
  for (const changed of changedOperations) {
    expect(
      signature(optedIn, { ...pack, operations: [operation("record_item"), changed] }),
    ).not.toBe(initial);
  }
  expect(signature({ ...optedIn, contractVersion: "receiving-v2" })).not.toBe(initial);
  expect(signature({ ...optedIn, steps: [...optedIn.steps].reverse() })).not.toBe(initial);
});

test("host-writing flows retain the pack version fence even with a stable contract", () => {
  const host = {
    ...pack,
    operations: [operation("record_item"), { ...operation("finish_item"), hostBinding: "ship" }],
  };
  expect(signature(optedIn, { ...host, version: "2" })).not.toBe(signature(optedIn, host));
  const compensated = {
    ...optedIn,
    steps: [
      {
        action: "record_item",
        input: { name: "First" },
        compensate: { action: "finish_item", input: { name: "Undo" } },
      },
      { action: "record_item", input: { name: "Second" } },
    ],
  };
  expect(signature(compensated, { ...host, version: "2" })).not.toBe(signature(compensated, host));
});

test("stable native flows include their row policy", async () => {
  const database = createDatabase("postgres://localhost/unused");
  const nativeFlow = {
    ...optedIn,
    steps: [
      { action: "create_item", input: { name: "First" } },
      { action: "create_item", input: { name: "Second" } },
    ],
  };
  const nativePack = async (policy?: { row: { kind: "owner" | "tenant" } }) =>
    (
      await installPackFactory(database, () => ({
        name: pack.name,
        namespace: "flow_contract_native_test",
        version: "1",
        entities: [
          {
            name: "item",
            title: "Item",
            source: { kind: "native" },
            fields: { name: { ...field, required: true } },
            policy,
          },
        ],
      }))
    ).pack;
  try {
    const owner = await nativePack({ row: { kind: "owner" } });
    const tenant = await nativePack({ row: { kind: "tenant" } });
    expect(signature(nativeFlow, owner)).not.toBe(signature(nativeFlow, tenant));
    expect(signature(nativeFlow, { ...owner, version: "2" })).toBe(signature(nativeFlow, owner));
  } finally {
    await database.close();
  }
});
