export function createPack() {
  return {
    name: "客户分类备注",
    namespace: "category_notes",
    version: "1",
    entities: [
      {
        name: "category",
        title: "客户分类",
        source: { kind: "host", mapping: { label: "name" } },
        fields: { label: { type: "string", title: "分类名称", required: true } },
      },
      {
        name: "category_note",
        title: "分类备注",
        source: { kind: "native" },
        fields: {
          category_id: { type: "integer", title: "原分类 ID", required: true, minimum: 1 },
          note: { type: "string", title: "备注", required: true, minLength: 1 },
        },
      },
    ],
  } as const;
}
