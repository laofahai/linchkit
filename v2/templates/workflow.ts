export function createPack() {
  return {
    name: "物料入库审批",
    namespace: "materials_workflow",
    version: "1",
    configuration: [
      {
        resource: "approval_reminder_hours",
        title: "待审批提醒时限（小时）",
        initial: 0,
        minimum: 0,
        maximum: 8760,
      },
    ],
    reminders: [{ entity: "material", state: "pending", resource: "approval_reminder_hours" }],
    entities: [
      {
        name: "material",
        title: "物料",
        source: { kind: "native" },
        workflow: {
          field: "status",
          title: "入库状态",
          initial: "draft",
          states: ["draft", "pending", "approved"],
          stateLabels: { draft: "草稿", pending: "待审批", approved: "已批准" },
          transitions: [
            { name: "submit_material", title: "提交入库申请", from: "draft", to: "pending" },
            {
              name: "approve_material",
              title: "批准入库",
              from: "pending",
              to: "approved",
              requiresHuman: true,
            },
          ],
        },
        fields: {
          label: { type: "string", title: "物料名称", required: true, minLength: 1 },
          quantity: { type: "integer", title: "登记数量", required: true, minimum: 0 },
        },
      },
    ],
  } as const;
}
