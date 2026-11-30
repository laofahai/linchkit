export function createPack() {
  return {
    name: "收货入库",
    namespace: "warehouse_receiving",
    version: "1",
    configuration: [
      {
        resource: "approval_reminder_hours",
        title: "待审批提醒时限（小时）",
        initial: 24,
        minimum: 0,
        maximum: 8760,
      },
    ],
    reminders: [
      { entity: "receiving_request", state: "pending", resource: "approval_reminder_hours" },
    ],
    relations: [
      {
        from: "receiving_request",
        field: "category_id",
        to: "category",
        labelField: "label",
        title: "供应渠道",
      },
    ],
    entities: [
      {
        name: "receiving_request",
        title: "入库申请",
        source: { kind: "native" },
        fields: {
          label: { type: "string", title: "物料名称", required: true, minLength: 1 },
          quantity: { type: "integer", title: "到货数量", required: true, minimum: 1 },
          category_id: { type: "integer", title: "供应渠道", required: true, minimum: 1 },
        },
        workflow: {
          field: "status",
          title: "审批状态",
          initial: "draft",
          states: ["draft", "pending", "approved", "rejected"],
          edit: {
            name: "amend_receiving_request",
            title: "修改申请",
            states: ["draft", "rejected"],
          },
          stateLabels: { draft: "草稿", pending: "待审批", approved: "已批准", rejected: "已驳回" },
          transitions: [
            { name: "submit_receiving_request", title: "提交审批", from: "draft", to: "pending" },
            {
              name: "approve_receiving_request",
              title: "批准入库",
              from: "pending",
              to: "approved",
              requiresHuman: true,
            },
            {
              name: "reject_receiving_request",
              title: "驳回申请",
              from: "pending",
              to: "rejected",
              requiresHuman: true,
            },
            {
              name: "resubmit_receiving_request",
              title: "重新提交",
              from: "rejected",
              to: "pending",
            },
          ],
        },
      },
      {
        name: "category",
        title: "供应渠道",
        source: { kind: "host", mapping: { label: "name" } },
        fields: { label: { type: "string", title: "渠道名称", required: true } },
      },
    ],
  } as const;
}
