import { z } from "zod";
import type { Actor } from "../core";
import type { HostRecordAction } from "./actions";
import type { HostField, HostReader } from "./host";

const field = z.object({
  string: z.string(),
  type: z.string(),
  required: z.boolean().optional(),
  relation: z.string().optional(),
});

const scalarTypes: Record<string, HostField["valueType"]> = {
  char: "string",
  text: "string",
  selection: "string",
  date: "string",
  datetime: "string",
  integer: "integer",
  float: "number",
  monetary: "number",
  boolean: "boolean",
};

export interface OdooConnection {
  url: string;
  database: string;
  username: string;
  apiKey: string;
}

export function configuredOdoo(environment = process.env) {
  function requireSetting(name: string) {
    const value = environment[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  }
  return {
    organization: requireSetting("LINCHKIT_ODOO_ORGANIZATION"),
    connection: {
      url: requireSetting("LINCHKIT_ODOO_URL"),
      database: requireSetting("LINCHKIT_ODOO_DATABASE"),
      username: requireSetting("LINCHKIT_ODOO_USERNAME"),
      apiKey: requireSetting("LINCHKIT_ODOO_API_KEY"),
    },
  };
}

type Credentials = Pick<OdooConnection, "username" | "apiKey">;
type PrincipalCredentials = (
  actor: Parameters<HostRecordAction>[0],
) => Credentials | undefined | Promise<Credentials | undefined>;

type Fetch = (input: URL, init: RequestInit) => Promise<Response>;

class OdooRefusal extends Error {
  constructor(readonly denied: boolean) {
    super("Odoo rejected the request");
  }
}

function odooClient(options: { url: string; database: string; model: string; fetch?: Fetch }) {
  const endpoint = new URL("/jsonrpc", options.url);
  if (
    endpoint.protocol !== "https:" &&
    !(
      endpoint.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    )
  ) {
    throw new Error("An HTTPS Odoo endpoint is required");
  }
  if (endpoint.username || endpoint.password || !/^[a-z][a-z0-9_.]+$/.test(options.model)) {
    throw new Error("Invalid Odoo model or allowed fields");
  }
  const request = options.fetch ?? fetch;
  async function rpc(
    service: "common" | "object",
    method: string,
    args: unknown[],
    allowVoid = false,
  ) {
    const id = crypto.randomUUID();
    const response = await request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        jsonrpc: "2.0",
        method: "call",
        params: { service, method, args },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Unable to reach Odoo");
    const output = z
      .object({
        jsonrpc: z.literal("2.0").optional(),
        id: z.literal(id),
        result: z.unknown().optional(),
        error: z.unknown().optional(),
      })
      .parse(await response.json());
    if (output.error !== undefined) {
      const error = z.object({ data: z.object({ name: z.string() }) }).safeParse(output.error);
      const name = error.success ? error.data.data.name : undefined;
      if (name === "odoo.exceptions.AccessError" || name === "odoo.exceptions.AccessDenied")
        throw new OdooRefusal(true);
      if (
        name === "odoo.exceptions.UserError" ||
        name === "odoo.exceptions.ValidationError" ||
        name === "odoo.exceptions.MissingError"
      )
        throw new OdooRefusal(false);
      throw new Error("Unrecognized Odoo error");
    }
    // Odoo omits result for a Python action returning None. Only a matched action
    // reply can advance to read-back; its acknowledgment never proves completion.
    if (!Object.hasOwn(output, "result") && !(allowVoid && output.jsonrpc === "2.0"))
      throw new Error("Missing Odoo result");
    return output.result;
  }

  return async function connect(credentials: Pick<OdooConnection, "username" | "apiKey">) {
    const { database, model } = options;
    const { username, apiKey } = credentials;
    const uid = await rpc("common", "authenticate", [database, username, apiKey, {}]);
    if (uid === false) throw new OdooRefusal(true);
    if (typeof uid !== "number" || !Number.isSafeInteger(uid) || uid <= 0)
      throw new Error("Invalid Odoo authentication response");
    return (method: string, args: unknown[], attributes: object) =>
      rpc(
        "object",
        "execute_kw",
        [database, uid, apiKey, model, method, args, attributes],
        method.startsWith("action_"),
      );
  };
}

export function odooReader(
  options: OdooConnection & {
    model: string;
    allowedFields: readonly string[];
    includeArchived?: boolean;
    credentials?: PrincipalCredentials;
    fetch?: Fetch;
  },
): HostReader {
  const connect = odooClient(options);
  if (
    !options.allowedFields.length ||
    options.allowedFields.some((name) => !/^[a-z_][a-z_0-9]*$/.test(name))
  )
    throw new Error("Invalid allowed fields");
  const principalCredentials = options.credentials;
  async function asPrincipal<T>(
    actor: Actor,
    fallback: T,
    operation: (credential: Credentials) => Promise<T>,
  ): Promise<T> {
    if (!principalCredentials || !actor.id || !actor.principalId || !actor.kind) return fallback;
    const credential = await principalCredentials({
      ...actor,
      id: actor.id,
      principalId: actor.principalId,
    });
    if (!credential?.username || !credential.apiKey) return fallback;
    try {
      return await operation(credential);
    } catch (error) {
      if (error instanceof OdooRefusal && error.denied) return fallback;
      throw error;
    }
  }
  async function readRecord(id: number, credential: Credentials) {
    const call = await connect(credential);
    const rows = z
      .array(z.record(z.string(), z.unknown()))
      .max(1)
      .parse(
        await call("search_read", [[["id", "=", id]]], {
          fields: options.allowedFields,
          limit: 1,
          ...(options.includeArchived && { context: { active_test: false } }),
        }),
      );
    const row = rows[0];
    if (!row) return null;
    if (principalCredentials && row.id !== id) throw new Error("Unexpected Odoo record");
    return Object.fromEntries(
      options.allowedFields.flatMap((name) =>
        Object.hasOwn(row, name) ? [[name, row[name]]] : [],
      ),
    );
  }

  return {
    async describe() {
      const execute = await connect(options);
      const values = z.record(z.string(), field).parse(
        await execute("fields_get", [options.allowedFields], {
          attributes: ["string", "type", "required", "relation"],
        }),
      );
      return options.allowedFields.flatMap((name) => {
        const details = Object.hasOwn(values, name) ? values[name] : undefined;
        return details
          ? [
              {
                name,
                label: details.string,
                type: details.type,
                required: details.required ?? false,
                relation: details.relation,
                valueType: scalarTypes[details.type],
                unsetValue: scalarTypes[details.type] === "string" ? (false as const) : undefined,
              },
            ]
          : [];
      });
    },
    async read(id) {
      if (principalCredentials || !Number.isSafeInteger(id) || id < 1) return null;
      return readRecord(id, options);
    },
    ...(principalCredentials && {
      async readFor(actor, id) {
        if (!Number.isSafeInteger(id) || id < 1) return null;
        return asPrincipal(actor, null, (credential) => readRecord(id, credential));
      },
      async searchFor(actor, { field, text, limit }) {
        if (
          !options.allowedFields.includes(field) ||
          field === "id" ||
          typeof text !== "string" ||
          text.length > 256 ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 20
        )
          throw new Error("Invalid host reference search");
        return asPrincipal(actor, [], async (credential) => {
          const call = await connect(credential);
          const rows = z
            .array(z.record(z.string(), z.unknown()))
            .max(limit)
            .parse(
              await call("search_read", [text.trim() ? [[field, "ilike", text.trim()]] : []], {
                fields: ["id", field],
                order: "id asc",
                limit,
                ...(options.includeArchived && { context: { active_test: false } }),
              }),
            );
          return rows.flatMap((row) => {
            const label = row[field];
            return typeof row.id === "number" &&
              Number.isSafeInteger(row.id) &&
              row.id > 0 &&
              typeof label === "string" &&
              label.trim()
              ? [{ id: row.id, label }]
              : [];
          });
        });
      },
    }),
  };
}

// Record actions can return instructions for a client, including opening a
// confirmation wizard. Only acknowledgments and a close command allow readback.
const actionAcknowledgment = z.union([
  z.boolean(),
  z.null(),
  z.undefined(),
  z.object({ type: z.literal("ir.actions.act_window_close") }),
]);

export function odooRecordAction(options: {
  url: string;
  database: string;
  model: string;
  method: string;
  verify: { field: string; equals: string | number | boolean };
  credentials: PrincipalCredentials;
  fetch?: Fetch;
}): HostRecordAction {
  const connect = odooClient(options);
  if (
    !/^action_[a-z][a-z0-9_]*$/.test(options.method) ||
    !/^[a-z][a-z0-9_]*$/.test(options.verify.field)
  ) {
    throw new Error("Expected a named Odoo business action and a verification field");
  }
  const { method, verify } = options;
  return async (actor, id) => {
    if (!Number.isSafeInteger(id) || id < 1) return { hostError: "host_rejected" };
    let call: Awaited<ReturnType<typeof connect>>;
    try {
      const credential = await options.credentials(actor);
      if (!credential?.username || !credential.apiKey) return { hostError: "host_access_denied" };
      call = await connect(credential);
    } catch (error) {
      return {
        hostError:
          error instanceof OdooRefusal && error.denied ? "host_access_denied" : "host_unavailable",
      };
    }
    try {
      const result = await call(method, [[id]], {});
      if (!actionAcknowledgment.safeParse(result).success)
        return { hostError: "host_outcome_unverified" };
    } catch (error) {
      if (error instanceof OdooRefusal)
        return { hostError: error.denied ? "host_access_denied" : "host_rejected" };
      return { hostError: "host_outcome_unverified" };
    }
    try {
      const result = await call("read", [[id]], { fields: [verify.field] });
      const fields = z.array(z.record(z.string(), z.unknown())).length(1).parse(result)[0];
      if (
        fields?.id === id &&
        Object.hasOwn(fields, verify.field) &&
        fields[verify.field] === verify.equals
      )
        return {
          evidence: `${options.model} #${id} · ${verify.field} = ${JSON.stringify(verify.equals)}`,
        };
    } catch {
      // The remote action returned; a failed read cannot establish its outcome.
    }
    return { hostError: "host_outcome_unverified" };
  };
}
