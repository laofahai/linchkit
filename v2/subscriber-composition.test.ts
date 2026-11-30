import { expect, test } from "bun:test";
import { installPackFactory, type PackDefinition } from "./installed";
import { composePack } from "./module-composition";
import type { Database } from "./storage/database";

const base: PackDefinition = {
  name: "Inventory",
  namespace: "inventory",
  version: "1.0.0",
  entities: [
    {
      name: "material",
      title: "Material",
      source: { kind: "native" },
      fields: { quantity: { type: "integer", title: "Quantity" } },
    },
  ],
};

const stock = {
  id: "stock_log",
  version: "1",
  entity: "material",
  async handle() {},
};
const extension = { id: "stock", version: "1.0.0", subscribers: [stock] };

test("independent modules contribute an installed subscriber with provenance", async () => {
  const definition = composePack(base, [extension]);
  const installed = await installPackFactory({} as Database, () => definition);
  expect(installed.definition.subscribers).toEqual([stock]);
  expect(installed.pack.composition?.sources["subscribers.stock_log"]).toEqual({
    id: "stock",
    version: "1.0.0",
  });
});

test("subscriber declarations reject unknown models, unsupported version labels and duplicate IDs", async () => {
  expect(() =>
    composePack(base, [
      {
        ...extension,
        subscribers: [{ ...stock, entity: "unknown" }],
      },
    ]),
  ).toThrow(/unknown declaration/);
  expect(() => composePack(base, [extension, { ...extension, id: "other" }])).toThrow(
    /Conflicting/,
  );
  await expect(
    installPackFactory({} as Database, () => ({
      ...base,
      subscribers: [{ ...stock, version: "  " }],
    })),
  ).rejects.toThrow(/subscriber/);
});
