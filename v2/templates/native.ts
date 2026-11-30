export function createPack() {
  return {
    name: "物料登记",
    namespace: "materials",
    version: "1",
    entities: [
      {
        name: "material",
        title: "物料",
        source: { kind: "native" },
        fields: {
          label: { type: "string", title: "物料名称", required: true, minLength: 1 },
          quantity: { type: "integer", title: "登记数量", required: true, minimum: 0 },
        },
      },
    ],
  } as const;
}
