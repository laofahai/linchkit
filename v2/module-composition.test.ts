import { expect, test } from "bun:test";
import type { Operation } from "./core";
import type { EntityDefinition } from "./entities";
import type { PackDefinition } from "./installed";
import { composePack, PackCompositionError, type PackModule } from "./module-composition";

const entity = (name: string): EntityDefinition => ({
  name,
  title: name,
  fields: { name: { type: "string", title: "Name", required: true } },
  source: { kind: "native" },
});

const base: PackDefinition = {
  name: "Base Pack",
  namespace: "base_pack",
  version: "1.2.3",
  entities: [entity("material")],
};

const addon = (id: string, declaration?: Partial<PackModule>): PackModule => ({
  id,
  version: "1.0.0",
  ...declaration,
});

const operation = (name: string) =>
  ({
    name,
    title: name,
    description: name,
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute() {
      return null;
    },
  }) satisfies Operation;

const batchField = { type: "string", title: "Batch" } as const;

test("rejects a module when a required dependency is missing", () => {
  const shipping = addon("shipping", { dependencies: { materials: "^1.0.0" } });
  expect(() => composePack(base, [shipping])).toThrow(PackCompositionError);
  expect(() => composePack(base, [shipping])).toThrow(/shipping.*missing.*materials/i);
});

test("matches a declared base dependency by namespace and checks its version", () => {
  expect(() =>
    composePack(base, [addon("shipping", { dependencies: { base_pack: ">=1.1.0 <2" } })]),
  ).not.toThrow();
  expect(() =>
    composePack(base, [addon("shipping", { dependencies: { base_pack: "^2.0.0" } })]),
  ).toThrow(/shipping.*base_pack.*\^2\.0\.0.*1\.2\.3/);
});

test("rejects a module outside a required dependency version range", () => {
  const shipping = addon("shipping", { dependencies: { materials: "~1.2.0" } });
  expect(() => composePack(base, [shipping, addon("materials", { version: "1.3.0" })])).toThrow(
    /shipping.*materials.*~1\.2\.0.*1\.3\.0/,
  );
});

test("rejects a malformed dependency range that Bun would treat as a wildcard", () => {
  const shipping = addon("shipping", { dependencies: { base_pack: "junk || ^2.0.0" } });
  expect(() => composePack(base, [shipping])).toThrow(/shipping.*range.*base_pack/i);
});

test("reports a dependency cycle in the effective graph", () => {
  const shipping = addon("shipping", { dependencies: { materials: "*" } });
  const materials = addon("materials", { dependencies: { shipping: "*" } });
  expect(() => composePack(base, [shipping, materials])).toThrow(/cycle.*materials.*shipping/i);
});

test("rejects duplicate modules and a module that shadows the base", () => {
  expect(() => composePack(base, [addon("base_pack")])).toThrow(/duplicate.*base_pack/i);
  expect(() => composePack(base, [addon("shipping"), addon("shipping")])).toThrow(
    /duplicate.*shipping/i,
  );
});

test("requires a direct dependency to extend an entity owned by another module", () => {
  const storage = addon("storage", { entities: [entity("warehouse")] });
  const shipping = addon("shipping", {
    fields: [{ entity: "warehouse", fields: { batch: batchField } }],
  });
  expect(() => composePack(base, [storage, shipping])).toThrow(/shipping.*warehouse.*storage/i);
  expect(
    composePack(base, [storage, { ...shipping, dependencies: { storage: "1.x" } }]).entities?.[1]
      ?.fields.batch,
  ).toEqual(batchField);
});

test("rejects an extension to an unknown entity", () => {
  const shipping = addon("shipping", {
    fields: [{ entity: "warehouse", fields: { batch: batchField } }],
  });
  expect(() => composePack(base, [shipping])).toThrow(/shipping.*unknown.*warehouse/i);
});

test("rejects field and entity claims without replacement precedence", () => {
  const field = { entity: "material", fields: { batch: batchField } };
  expect(() =>
    composePack(base, [
      addon("shipping", { fields: [field] }),
      addon("storage", { fields: [field] }),
    ]),
  ).toThrow(/entities\.material\.fields\.batch.*shipping.*storage/);
  expect(() =>
    composePack(base, [
      addon("shipping", { fields: [{ entity: "material", fields: { name: batchField } }] }),
    ]),
  ).toThrow(/entities\.material\.fields\.name.*base_pack.*shipping/);
  expect(() => composePack(base, [addon("shipping", { entities: [entity("material")] })])).toThrow(
    /entities\.material.*base_pack.*shipping/,
  );
});

test("rejects an authored operation that shadows a generated operation", () => {
  expect(() =>
    composePack(base, [addon("shipping", { operations: [operation("read_material")] })]),
  ).toThrow(/operations\.read_material.*base_pack.*shipping/);
});

test("rejects duplicate operation, relation and flow declarations", () => {
  const host: EntityDefinition = {
    ...entity("stock_location"),
    source: { kind: "host", mapping: { name: "display_name" } },
  };
  const at = { type: "integer", title: "Location" } as const;
  const related: PackDefinition = {
    ...base,
    entities: [{ ...entity("material"), fields: { ...entity("material").fields, at } }, host],
  };
  const relation = {
    from: "material",
    field: "at",
    to: "stock_location",
    labelField: "name",
    title: "Location",
  };
  const audit = operation("audit_receipt");
  const flow = {
    name: "receive_material",
    title: "Receive material",
    description: "Receive material",
    inputSchema: audit.inputSchema,
    steps: [
      { action: "create_material", input: { name: "Part" } },
      { action: "audit_receipt", input: {} },
    ],
  } as const;
  const shipping = addon("shipping", { operations: [audit], relations: [relation], flows: [flow] });
  expect(() => composePack(related, [shipping, addon("storage", { operations: [audit] })])).toThrow(
    /operations\.audit_receipt.*shipping.*storage/,
  );
  expect(() =>
    composePack(related, [shipping, addon("storage", { relations: [relation] })]),
  ).toThrow(/relations\.material\.at.*shipping.*storage/);
  expect(() => composePack(related, [shipping, addon("storage", { flows: [flow] })])).toThrow(
    /flows\.receive_material.*shipping.*storage/,
  );
});

test("preserves stable declaration ownership and dependency order regardless of module input order", () => {
  const storage = addon("storage", { entities: [entity("warehouse")] });
  const shipping = addon("shipping", {
    version: "1.1.0",
    dependencies: { storage: "^1.0.0" },
    fields: [{ entity: "warehouse", fields: { batch: batchField } }],
    operations: [operation("mark_shipped")],
  });
  const labeling = addon("labeling", { entities: [entity("label")] });
  const result = composePack(base, [shipping, storage, labeling]);
  expect(result.entities?.map(({ name }) => name)).toEqual(["material", "label", "warehouse"]);
  expect(result.composition?.modules).toEqual([
    { id: "base_pack", version: "1.2.3" },
    { id: "labeling", version: "1.0.0" },
    { id: "storage", version: "1.0.0" },
    { id: "shipping", version: "1.1.0" },
  ]);
  expect(result.composition?.sources).toMatchObject({
    "entities.material": { id: "base_pack", version: "1.2.3" },
    "entities.warehouse": { id: "storage", version: "1.0.0" },
    "entities.warehouse.fields.name": { id: "storage", version: "1.0.0" },
    "entities.warehouse.fields.batch": { id: "shipping", version: "1.1.0" },
    "operations.read_warehouse": { id: "storage", version: "1.0.0" },
    "operations.mark_shipped": { id: "shipping", version: "1.1.0" },
  });
  expect(JSON.stringify(result)).toBe(
    JSON.stringify(composePack(base, [labeling, storage, shipping])),
  );
});

test("composes frozen declarations without modifying base, extension, or their field maps", () => {
  const material = entity("material");
  Object.freeze(material.fields);
  const frozenBase = Object.freeze({ ...base, entities: Object.freeze([Object.freeze(material)]) });
  const fields = Object.freeze({ batch: batchField });
  const shipping = Object.freeze(
    addon("shipping", {
      fields: Object.freeze([Object.freeze({ entity: "material", fields })]),
    }),
  );
  const effective = composePack(frozenBase, Object.freeze([shipping]));
  expect(effective.entities?.[0]?.fields).toEqual({ ...material.fields, batch: batchField });
  expect(material.fields).toEqual({ name: { type: "string", title: "Name", required: true } });
  expect(shipping.fields).toEqual([{ entity: "material", fields: { batch: batchField } }]);
});

test("attaches contributed field policy and preserves the owning entity's row policy", () => {
  const material: EntityDefinition = {
    ...entity("material"),
    policy: { row: { kind: "owner" }, fields: { name: { write: ["editor"] } } },
  };
  const shipping = addon("shipping", {
    fields: [
      {
        entity: "material",
        fields: { batch: batchField },
        access: { batch: { read: ["shipping"] } },
      },
    ],
  });
  const effective = composePack({ ...base, entities: [material] }, [shipping]);
  expect(effective.entities?.[0]?.policy).toEqual({
    row: { kind: "owner" },
    fields: { name: { write: ["editor"] }, batch: { read: ["shipping"] } },
  });
  expect(effective.composition?.sources["entities.material.policy.fields.batch"]).toEqual({
    id: "shipping",
    version: "1.0.0",
  });
});

test("cannot use a field extension to change a previously declared field policy", () => {
  const shipping = addon("shipping", {
    fields: [
      {
        entity: "material",
        fields: { batch: batchField },
        access: { name: { read: ["shipping"] } },
      },
    ],
  });
  expect(() => composePack(base, [shipping])).toThrow(/shipping.*access.*material\.name/i);
});

test("an empty field access declaration does not enable row policy on the target", () => {
  const shipping = addon("shipping", {
    fields: [{ entity: "material", fields: { batch: batchField }, access: {} }],
  });
  const effective = composePack(base, [shipping]);
  expect(effective.entities?.[0]?.policy).toBeUndefined();
  expect(effective.composition?.sources["entities.material.policy.row"]).toBeUndefined();
});

test("composes validation rules and panels with source metadata for module-contributed fields", () => {
  const quantity = { type: "integer", title: "Quantity" } as const;
  const storage = addon("storage", {
    fields: [
      {
        entity: "material",
        fields: { quantity },
        access: { quantity: { write: ["internal"] } },
      },
    ],
  });
  const panel = { id: "stock", entity: "material", title: "Stock", fields: ["id", "quantity"] };
  const rule = { id: "positive_stock", entity: "material", field: "quantity", minimum: 1 };
  const shipping = addon("shipping", {
    dependencies: { storage: "1.0.0" },
    panels: [panel],
    rules: [rule],
  });
  const effective = composePack(base, [storage, shipping]);
  expect(effective.panels).toEqual([panel]);
  expect(effective.rules).toEqual([rule]);
  expect(effective.entities?.[0]?.policy?.row).toEqual({ kind: "tenant" });
  expect(effective.composition?.sources).toMatchObject({
    "panels.stock": { id: "shipping", version: "1.0.0" },
    "rules.positive_stock": { id: "shipping", version: "1.0.0" },
  });
  expect(() => composePack(base, [storage, { ...shipping, dependencies: {} }])).toThrow(
    /shipping.*material\.fields\.quantity.*storage/,
  );
});
