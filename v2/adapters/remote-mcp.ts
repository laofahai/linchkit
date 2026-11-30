import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRuntime, type IndustryPack } from "../core";
import type { HostActionReceipt } from "../host-attempt-receipt";
import type { IdentityActor, IdentityAuthenticator } from "../identity";
import { mcpServer } from "./mcp";

type HostReceipt = (
  actor: IdentityActor,
  operation: string,
  requestKey: string,
) => Promise<HostActionReceipt | null>;

const idleTimeoutMs = 30 * 60_000;
const maxSessions = 256;
const maxSessionsPerCredential = 8;

function failure(status: number, message: string, headers?: HeadersInit) {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status, headers },
  );
}

function openSession({
  actor,
  pack,
  generation,
  hostReceipt,
  onClose,
}: {
  actor: IdentityActor;
  pack: IndustryPack;
  generation?: string;
  hostReceipt?: HostReceipt;
  onClose: () => void;
}) {
  const runtime = createRuntime(pack, actor);
  const server = mcpServer({
    async describe() {
      return {
        name: runtime.name,
        version: runtime.version,
        generation,
        operations: runtime.catalog,
      };
    },
    ...(hostReceipt && {
      hostReceipt: (operation: string, requestKey: string) =>
        hostReceipt(actor, operation, requestKey),
    }),
    invoke: runtime.invoke,
  });
  const id = crypto.randomUUID();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => id,
    enableJsonResponse: true,
    onsessionclosed: onClose,
  });
  return {
    id,
    server,
    transport,
    owner: actor.credentialId,
    scope: actor.scope,
    grants: JSON.stringify([...actor.grants].sort()),
    active: 0,
    lastUsed: Date.now(),
  };
}

// Each hosted model snapshot owns its sessions. After a reload, the next request receives
// 404 and the MCP client must initialize against the new model before running another action.
export function remoteMcpHandler(options: {
  identity: IdentityAuthenticator;
  pack: IndustryPack;
  origin: URL;
  generation?: string;
  hostReceipt?: HostReceipt;
}) {
  const sessions = new Map<string, ReturnType<typeof openSession>>();

  return async (request: Request) => {
    const host = request.headers.get("host");
    const origin = request.headers.get("origin");
    if (
      new URL(request.url).host !== options.origin.host ||
      (host !== null && host !== options.origin.host) ||
      (origin !== null && origin !== options.origin.origin)
    )
      return failure(403, "Unexpected host or origin");
    const actor = request.headers.has("authorization")
      ? await options.identity.authenticate(request)
      : null;
    if (actor?.kind !== "agent")
      return failure(401, "A valid delegated bearer credential is required", {
        "WWW-Authenticate": 'Bearer realm="LinchKit"',
      });
    if (!["GET", "POST", "DELETE"].includes(request.method))
      return failure(405, "Method not allowed", { Allow: "POST, DELETE" });

    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!session.active && now - session.lastUsed >= idleTimeoutMs) {
        sessions.delete(id);
        void session.server.close();
      }
    }
    const supplied = request.headers.get("mcp-session-id");
    let session = supplied === null ? undefined : sessions.get(supplied);
    if (supplied !== null) {
      if (!session || session.owner !== actor.credentialId || session.scope !== actor.scope)
        return failure(404, "Unknown MCP session; initialize again");
      if (session.grants !== JSON.stringify([...actor.grants].sort())) {
        sessions.delete(supplied);
        if (!session.active) await session.server.close();
        return failure(404, "Delegated actions changed; initialize again");
      }
    }
    // This endpoint returns JSON for requests and offers no standalone notification stream.
    if (request.method === "GET")
      return failure(405, "SSE stream unavailable", { Allow: "POST, DELETE" });
    // Closing the SDK transport while a JSON response is pending discards its resolver.
    // Leave that request running and let the client retry only the session close.
    if (request.method === "DELETE" && session?.active)
      return failure(
        409,
        "A request is in progress. Retry closing the session after its response.",
      );
    if (!session) {
      if (request.method !== "POST") return failure(400, "Mcp-Session-Id is required");
      if (
        sessions.size >= maxSessions ||
        [...sessions.values()].filter((item) => item.owner === actor.credentialId).length >=
          maxSessionsPerCredential
      )
        return failure(429, "MCP session limit reached");
      const opened = openSession({
        actor,
        pack: options.pack,
        hostReceipt: options.hostReceipt,
        generation: options.generation,
        onClose: () => sessions.delete(opened.id),
      });
      // Reserve capacity before the first await, including while parsing an initialization request.
      sessions.set(opened.id, opened);
      session = opened;
    }
    session.active++;
    try {
      if (supplied === null) await session.server.connect(session.transport);
      const response = await session.transport.handleRequest(request);
      if (
        supplied === null &&
        (!response.ok || response.headers.get("mcp-session-id") !== session.id)
      )
        sessions.delete(session.id);
      return response;
    } finally {
      session.active--;
      session.lastUsed = Date.now();
      if (!session.transport.sessionId) sessions.delete(session.id);
      if (!session.active && !sessions.has(session.id)) await session.server.close();
    }
  };
}
