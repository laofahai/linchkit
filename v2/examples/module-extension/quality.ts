import type { PackModule } from "../../sdk";

export const quality: PackModule = {
  id: "quality",
  version: "1.0.0",
  dependencies: { material_register: "^1.0.0" },
  fields: [
    {
      entity: "material",
      fields: { inspection_lot: { type: "string", title: "质检批次" } },
      access: { inspection_lot: { read: ["quality.inspect"], write: ["quality.inspect"] } },
    },
  ],
  rules: [{ id: "positive_quantity", entity: "material", field: "quantity", minimum: 1 }],
  panels: [{ id: "inspection", entity: "material", title: "质检", fields: ["inspection_lot"] }],
};
