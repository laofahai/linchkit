export function createPack() {
  return {
    name: "客户分类",
    namespace: "contact_categories",
    version: "1",
    entities: [
      {
        name: "category",
        title: "客户分类",
        source: { kind: "host", mapping: { label: "name" } },
        fields: {
          label: { type: "string", title: "分类名称", required: true },
        },
      },
    ],
  } as const;
}
