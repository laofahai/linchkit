import { createHostRecordAction, type PackEnvironment } from "../../../v2/sdk";

export function createPack(environment: PackEnvironment) {
  return {
    name: "Odoo 客户分类管理",
    namespace: "customer_categories",
    version: "3",
    entities: [
      {
        name: "category",
        title: "客户分类",
        source: { kind: "host", mapping: { label: "name", active: "active" } },
        fields: {
          label: { type: "string", title: "分类名称", required: true },
          active: { type: "boolean", title: "是否启用", required: true },
        },
      },
      {
        name: "archive_ticket",
        title: "归档工单",
        source: { kind: "native" },
        fields: {
          category_id: { type: "integer", title: "客户分类编号", minimum: 1, required: true },
        },
        workflow: {
          field: "status",
          title: "工单状态",
          initial: "draft",
          states: ["draft", "prepared", "finished", "reverted"],
          transitions: [
            { name: "prepare_archive_ticket", title: "准备归档", from: "draft", to: "prepared" },
            { name: "finish_archive_ticket", title: "完成归档", from: "prepared", to: "finished" },
            { name: "undo_archive_ticket", title: "撤销准备", from: "prepared", to: "reverted" },
          ],
        },
      },
    ],
    flows: [
      {
        name: "category_archive",
        title: "客户分类归档",
        description: "准备工单，归档 Odoo 客户分类，并记录归档结果。",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["ticket"],
          properties: {
            ticket: { type: "string", title: "归档工单 ID", minLength: 1 },
          },
        },
        steps: [
          {
            id: "prepared",
            action: "prepare_archive_ticket",
            input: { id: { from: "ticket" } },
            compensate: {
              action: "undo_archive_ticket",
              input: { id: { fromStep: "prepared", field: "id" } },
            },
          },
          {
            action: "archive_category",
            input: { id: { fromStep: "prepared", field: "category_id" } },
            verify: {
              action: "read_category",
              input: { id: { fromStep: "prepared", field: "category_id" } },
              field: "active",
              equals: false,
            },
          },
          {
            action: "finish_archive_ticket",
            input: { id: { fromStep: "prepared", field: "id" } },
          },
        ],
      },
    ],
    operations: [
      createHostRecordAction({
        name: "archive_category",
        title: "归档客户分类",
        description: "停用一个已结束使用的客户分类。执行后从 Odoo 回读启用状态。",
        binding: "archive_category",
        entity: { name: "category", title: "客户分类", when: { field: "active", equals: true } },
        verifiedSummary: "客户分类已归档",
        environment,
      }),
    ],
  } as const;
}
