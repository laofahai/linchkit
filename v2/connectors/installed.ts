import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CorrelatedHostRecordAction,
  type HostRecordAction,
  validCorrelatedHostActions,
} from "./actions";
import type { HostReader } from "./host";
import { configuredOdoo, odooReader } from "./odoo";

export interface HostProvider {
  scope: string;
  reader: HostReader;
  actions?: Readonly<Record<string, HostRecordAction>>;
  correlatedActions?: Readonly<Record<string, CorrelatedHostRecordAction>>;
}

export function validateCorrelatedHostActions(host: HostProvider) {
  const actions = host.correlatedActions;
  if (
    actions !== undefined &&
    (!validCorrelatedHostActions(actions) ||
      Object.keys(actions).some((name) => host.actions && Object.hasOwn(host.actions, name)))
  ) {
    throw new Error("Invalid correlated host action or overlapping legacy action binding");
  }
}

/** A trusted deployment module can supply a reader for one organization. */
export async function installedHost(
  environment: Record<string, string | undefined> = process.env,
): Promise<HostProvider | undefined> {
  const modulePath = environment.LINCHKIT_HOST_MODULE;
  const model = environment.LINCHKIT_ODOO_MODEL;
  const fields = environment.LINCHKIT_ODOO_FIELDS;
  if (modulePath) {
    if (model || fields)
      throw new Error("Choose either LINCHKIT_HOST_MODULE or the generic Odoo host");
    if (!isAbsolute(modulePath))
      throw new Error("LINCHKIT_HOST_MODULE must be an absolute local path");
    const module = await import(pathToFileURL(modulePath).href);
    if (typeof module.createHostProvider !== "function") {
      throw new Error("Host module must export createHostProvider");
    }
    const host = await module.createHostProvider();
    if (
      typeof host?.scope !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(host.scope) ||
      typeof host.reader?.describe !== "function" ||
      typeof host.reader?.read !== "function" ||
      (host.reader.readFor !== undefined && typeof host.reader.readFor !== "function") ||
      (host.reader.searchFor !== undefined && typeof host.reader.searchFor !== "function") ||
      (host.actions !== undefined &&
        (!host.actions ||
          typeof host.actions !== "object" ||
          Array.isArray(host.actions) ||
          Object.entries(host.actions).some(
            ([name, action]) =>
              !/^[a-z][a-z0-9_]{0,63}$/.test(name) || typeof action !== "function",
          )))
    ) {
      throw new Error("Invalid host provider scope or reader");
    }
    validateCorrelatedHostActions(host);
    return {
      scope: host.scope,
      reader: host.reader,
      ...(host.actions && { actions: host.actions }),
      ...(host.correlatedActions && { correlatedActions: host.correlatedActions }),
    };
  }
  if (!model && !fields) return undefined;
  if (!model || !fields)
    throw new Error(
      "The generic Odoo host requires both LINCHKIT_ODOO_MODEL and LINCHKIT_ODOO_FIELDS",
    );
  const { connection, organization } = configuredOdoo(environment);
  return {
    scope: organization,
    reader: odooReader({
      ...connection,
      model,
      allowedFields: fields.split(",").map((field) => field.trim()),
    }),
  };
}
