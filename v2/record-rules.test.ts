import { expect, test } from "bun:test";
import type { EntityDefinition } from "./entities";
import { bindRecordRules, recordRulesAllow } from "./record-rules";

const entity: EntityDefinition = {
  name: "material",
  title: "Material",
  source: { kind: "native" },
  fields: { quantity: { type: "integer", title: "Quantity" } },
};
const minimum = { id: "positive_quantity", entity: "material", field: "quantity", minimum: 1 };

test("record rules bind once and constrain a submitted optional number when present", () => {
  const rules = bindRecordRules([minimum], [entity]).get("material") ?? [];
  expect(rules).toEqual([minimum]);
  expect(recordRulesAllow(rules, {})).toBe(true);
  expect(recordRulesAllow(rules, { quantity: 1 })).toBe(true);
  expect(recordRulesAllow(rules, { quantity: 0 })).toBe(false);
  expect(recordRulesAllow(rules, { quantity: "1" })).toBe(false);
});

test("record rules reject ambiguous IDs, nonnumeric fields, and unknown targets", () => {
  expect(() => bindRecordRules([minimum, minimum], [entity])).toThrow(/duplicate/i);
  expect(() => bindRecordRules([{ ...minimum, field: "missing" }], [entity])).toThrow();
  expect(() => bindRecordRules([{ ...minimum, entity: "missing" }], [entity])).toThrow();
  expect(() => bindRecordRules([{ ...minimum, minimum: Infinity }], [entity])).toThrow();
  expect(() =>
    bindRecordRules([minimum], [{ ...entity, source: { kind: "host", mapping: {} } }]),
  ).toThrow();
});
