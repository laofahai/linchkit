import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { InputField, Operation } from "./core";
import { RecordPanels } from "./frontend/record-panels";
import { bindRecordPanels, type RecordPanel, visibleRecordPanels } from "./record-views";

const fields = {
  title: { type: "string", title: "Title" },
  enabled: { type: "boolean", title: "Enabled" },
  internal: { type: "integer", title: "Internal score" },
} satisfies Record<string, InputField>;
const reader: Operation = {
  name: "read_order",
  title: "Read order",
  description: "Read one order",
  entityView: { name: "order", title: "Order", source: "native", role: "read" },
  input: { name: "id", label: "ID" },
  outputSchema: { type: "object", properties: fields, required: [], additionalProperties: false },
  async inspect() {
    return null;
  },
};
const panel: RecordPanel = {
  id: "summary",
  entity: "order",
  title: "Summary",
  fields: ["enabled", "internal", "title"],
};

test("record panels bind in declaration order and reject duplicate identifiers on a target", () => {
  const first = { ...panel, id: "z_first" };
  expect(bindRecordPanels([first, panel], [reader]).get("order")).toEqual([first, panel]);
  expect(() => bindRecordPanels([panel, { ...panel, title: "Duplicate" }], [reader])).toThrow();
});

test("record panels reject undeclared targets, unknown fields and duplicate fields", () => {
  for (const candidate of [
    { ...panel, entity: "invoice" },
    { ...panel, fields: ["missing"] },
    { ...panel, fields: ["constructor"] },
    { ...panel, fields: ["title", "title"] },
    { ...panel, fields: [] },
  ]) {
    expect(() => bindRecordPanels([candidate], [reader])).toThrow();
  }
});

test("panel discovery keeps projected fields and omits panels with no visible fields", () => {
  const restricted = { ...panel, id: "restricted", fields: ["internal"] };
  const visible = visibleRecordPanels([panel, restricted], {
    title: fields.title,
    enabled: fields.enabled,
  });
  expect(visible).toEqual([{ ...panel, fields: ["enabled", "title"] }]);
});

test("record detail panels render only fields present in both the projected schema and record", () => {
  const restricted = { ...panel, id: "restricted", title: "Restricted", fields: ["internal"] };
  const missing = { ...panel, id: "missing", title: "Missing", fields: ["title"] };
  const html = renderToStaticMarkup(
    createElement(RecordPanels, {
      panels: [panel, restricted, missing],
      properties: { title: fields.title, enabled: fields.enabled },
      row: { enabled: false, internal: 81855 },
    }),
  );
  expect(html).toContain("Summary");
  expect(html).toContain("Enabled");
  expect(html).toContain("否");
  for (const hidden of ["Restricted", "Internal score", "81855", "Missing", ">Title<"]) {
    expect(html).not.toContain(hidden);
  }
});
