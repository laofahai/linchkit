import { expect, test } from "bun:test";
import type { EntityDefinition } from "./entities";
import type { PackDefinition } from "./installed";
import { composePack, type PackModule } from "./module-composition";
import { reconcileModuleRetention } from "./module-retention";
import { assertCompatible } from "./pack-contract";

const asset: EntityDefinition = {
  name: "asset",
  title: "Asset",
  source: { kind: "native" },
  fields: { quantity: { type: "integer", title: "Quantity", required: true } },
};
const base: PackDefinition = { name: "inventory", version: "1.0.0", entities: [asset] };
const quality: PackModule = {
  id: "quality",
  version: "1.0.0",
  fields: [
    {
      entity: "asset",
      fields: { score: { type: "integer", title: "Quality score", minimum: 0 } },
      access: { score: { read: ["quality.read"], write: ["quality.edit"] } },
    },
  ],
  rules: [{ id: "quality_score", entity: "asset", field: "score", minimum: 10 }],
  panels: [{ id: "quality_inspection", entity: "asset", title: "Inspection", fields: ["score"] }],
};

function admit(previous: PackDefinition, next: PackDefinition) {
  const baseline = reconcileModuleRetention(previous, next);
  assertCompatible(previous, baseline);
  return baseline;
}

function restart(baseline: PackDefinition): PackDefinition {
  return JSON.parse(JSON.stringify(baseline));
}

test("disabling a module reserves its optional field and policy without changing the effective pack", () => {
  const enabled = composePack(base, [quality]);
  const disabled = composePack(base, []);
  const baseline = admit(enabled, disabled);

  expect(disabled.entities?.[0]?.fields).not.toHaveProperty("score");
  expect(disabled.entities?.[0]?.policy).toBeUndefined();
  expect(disabled.rules).toBeUndefined();
  expect(disabled.panels).toBeUndefined();
  expect(disabled.composition?.sources).not.toHaveProperty("entities.asset.fields.score");
  expect(baseline.entities?.[0]?.fields.score).toEqual({
    type: "integer",
    title: "Quality score",
    minimum: 0,
  });
  expect(baseline.entities?.[0]?.policy).toEqual({
    row: { kind: "tenant" },
    fields: { score: { read: ["quality.read"], write: ["quality.edit"] } },
  });
  expect(baseline.composition?.modules).toEqual([{ id: "inventory", version: "1.0.0" }]);
  expect(baseline.composition?.sources["entities.asset.fields.score"]).toEqual({
    id: "quality",
    version: "1.0.0",
  });
});

test("an absent module stays reserved across restarts and can reintroduce a compatible field", () => {
  const enabled = composePack(base, [quality]);
  const disabled = composePack(base, []);
  const first = admit(enabled, disabled);
  const second = admit(restart(first), disabled);

  expect(restart(second)).toEqual(restart(first));
  const upgraded = composePack(base, [{ ...quality, version: "2.0.0" }]);
  expect(admit(restart(second), upgraded)).toEqual(upgraded);
});

test("retirement does not assign inherited access policy to a field named constructor", () => {
  const protectedBase: PackDefinition = {
    ...base,
    entities: [
      { ...asset, policy: { row: { kind: "tenant" }, fields: { quantity: { read: ["read"] } } } },
    ],
  };
  const module: PackModule = {
    id: "extension",
    version: "1.0.0",
    fields: [
      {
        entity: "asset",
        fields: { constructor: { type: "string" as const, title: "Manufacturer" } },
      },
    ],
  };
  const baseline = admit(composePack(protectedBase, [module]), composePack(protectedBase, []));

  expect(Object.entries(baseline.entities?.[0]?.fields ?? {})).toContainEqual([
    "constructor",
    { type: "string", title: "Manufacturer" },
  ]);
  expect(baseline.entities?.[0]?.policy?.fields).toEqual({ quantity: { read: ["read"] } });
});

test("another module cannot claim a retained field after restarting", () => {
  const enabled = composePack(base, [quality]);
  const disabled = composePack(base, []);
  const baseline = restart(admit(enabled, disabled));

  expect(() => admit(baseline, composePack(base, [{ ...quality, id: "other" }]))).toThrow(
    /requires a migration/,
  );
  expect(() => admit(enabled, composePack(base, [{ ...quality, id: "other" }]))).toThrow(
    /requires a migration/,
  );
  const enabledAsset = enabled.entities?.[0];
  if (!enabledAsset) throw new Error("Missing fixture entity");
  expect(() => admit(baseline, composePack({ ...base, entities: [enabledAsset] }, []))).toThrow(
    /requires a migration/,
  );
});

test("the old module cannot restore a retained field using a different type or weaker access", () => {
  const baseline = restart(admit(composePack(base, [quality]), composePack(base, [])));
  const changes: PackModule[] = [
    {
      ...quality,
      fields: [{ entity: "asset", fields: { score: { type: "integer", title: "Score" } } }],
    },
    {
      ...quality,
      rules: [],
      fields: [
        {
          entity: "asset",
          fields: { score: { type: "string", title: "Score" } },
          access: { score: { read: ["quality.read"], write: ["quality.edit"] } },
        },
      ],
    },
  ];
  for (const changed of changes) {
    expect(() => admit(baseline, composePack(base, [changed]))).toThrow(/requires a migration/);
  }
});

test("a legacy ledger never infers ownership of a previously installed field", () => {
  const enabled = composePack(base, [quality]);
  const { composition: _unknownSource, ...legacy } = enabled;
  const disabled = composePack(base, []);

  expect(() => admit(legacy, disabled)).toThrow(/requires a migration/);
  const upgradedLedger = restart(admit(legacy, enabled));
  expect(upgradedLedger.composition?.sources["entities.asset.fields.score"]).toBeUndefined();
  expect(() => admit(upgradedLedger, disabled)).toThrow(/requires a migration/);
  const newlyInstalled = admit(base, enabled);
  expect(() => admit(restart(newlyInstalled), disabled)).not.toThrow();
});

test("dropping a required module field or an optional base field requires a migration", () => {
  const extension: PackModule = {
    ...quality,
    fields: [
      { entity: "asset", fields: { score: { type: "integer", title: "Score", required: true } } },
    ],
  };
  const optionalBase = {
    ...base,
    entities: [
      { ...asset, fields: { ...asset.fields, memo: { type: "string" as const, title: "Memo" } } },
    ],
  };
  const disabled = composePack(base, []);

  expect(() => admit(composePack(base, [extension]), disabled)).toThrow(/requires a migration/);
  expect(() => admit(composePack(optionalBase, []), disabled)).toThrow(/requires a migration/);
});

test("retirement requires disabling the originating module in an explicit composition", () => {
  const enabled = composePack(base, [quality]);

  expect(() => admit(enabled, base)).toThrow(/requires a migration/);
  expect(() => admit(enabled, composePack(base, [{ id: quality.id, version: "2.0.0" }]))).toThrow(
    /requires a migration/,
  );
});

test("disabling a module does not permit deleting its native entity or a relation key", () => {
  const extension = { ...quality, entities: [{ ...asset, name: "inspection" }] };
  const location: EntityDefinition = {
    name: "location",
    title: "Location",
    source: { kind: "host", mapping: { name: "display_name" } },
    fields: { name: { type: "string", title: "Name" } },
  };
  const world = { ...base, entities: [asset, location] };
  const relation: PackModule = {
    id: "stock",
    version: "1.0.0",
    fields: [{ entity: "asset", fields: { location_id: { type: "integer", title: "Location" } } }],
    relations: [
      {
        from: "asset",
        field: "location_id",
        to: "location",
        labelField: "name",
        title: "Location",
      },
    ],
  };

  expect(() => admit(composePack(base, [extension]), composePack(base, []))).toThrow(
    /requires a migration/,
  );
  expect(() => admit(composePack(world, [relation]), composePack(world, []))).toThrow(
    /requires a migration/,
  );
});
