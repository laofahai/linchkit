import { odooReader, odooRecordAction } from "../../../v2/sdk";

export function createHostProvider() {
  function requireSetting(name: string) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing local probe setting ${name}`);
    return value;
  }
  const connection = {
    url: requireSetting("LINCHKIT_ODOO_URL"),
    database: requireSetting("LINCHKIT_ODOO_DATABASE"),
    model: "res.partner.category",
  };
  const reader = { username: "local_reader", apiKey: requireSetting("LINCHKIT_ODOO_API_KEY") };
  const editor = { username: "local_editor", apiKey: requireSetting("LK_ARCHIVE_EDITOR_KEY") };
  return {
    scope: "legacy",
    reader: odooReader({
      ...connection,
      ...reader,
      allowedFields: ["name", "active"],
      includeArchived: true,
    }),
    actions: {
      archive_category: odooRecordAction({
        ...connection,
        method: "action_archive",
        verify: { field: "active", equals: false },
        credentials(actor) {
          if (actor.scope !== "legacy" || !actor.principalId) return undefined;
          if (actor.principalId === process.env.LK_ARCHIVE_READER_ID) return reader;
          if (actor.principalId === process.env.LK_ARCHIVE_EDITOR_ID) return editor;
          return undefined;
        },
      }),
    },
  };
}
