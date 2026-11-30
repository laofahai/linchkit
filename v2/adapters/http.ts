import type { Runtime } from "../core";
import { previewPage, workspaceAsset } from "../web-routing";
export function webHandler(
  runtime: Runtime,
  options?: { origin: URL; generation?: string; actorScope?: string },
) {
  return async (req: Request) => {
    const url = new URL(req.url);
    if (
      options
        ? url.host !== options.origin.host
        : !["localhost", "127.0.0.1"].includes(url.hostname)
    )
      return new Response(null, { status: 403 });
    if (url.pathname === "/api/model" && req.method === "GET") {
      return Response.json({
        name: runtime.name,
        version: runtime.version,
        generation: options?.generation,
        actorScope: options?.actorScope,
        operations: runtime.catalog,
      });
    }
    if (url.pathname.startsWith("/api/views/") && req.method === "GET") {
      const name = url.pathname.slice("/api/views/".length);
      const view = runtime.catalog.find(
        (entry) => entry.name === name && entry.annotations?.readOnlyHint,
      );
      if (!view)
        return Response.json({ ok: false, error: "operation_unavailable" }, { status: 404 });
      const rawId = url.searchParams.get("id");
      const id =
        view.inputSchema.properties.id?.type === "integer" && rawId && /^[1-9][0-9]*$/.test(rawId)
          ? Number(rawId)
          : rawId;
      const result = await runtime.invoke(name, { id });
      return Response.json(result, {
        status: result.ok ? 200 : (actionErrors.get(result.error) ?? 404),
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/api/actions/") && req.method === "POST") {
      if (
        req.headers.has("origin") &&
        req.headers.get("origin") !== (options?.origin.origin ?? url.origin)
      )
        return new Response(null, { status: 403 });
      if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
        return new Response(null, { status: 415 });
      }
      let args: unknown;
      try {
        args = await req.json();
      } catch {
        return Response.json({ ok: false, error: "invalid_input" }, { status: 400 });
      }
      const result = await runtime.invoke(url.pathname.slice("/api/actions/".length), args);
      const status = result.ok ? 200 : (actionErrors.get(result.error) ?? 404);
      return Response.json(result, { status });
    }
    if (!options && req.method === "GET") {
      if (url.pathname === "/") return previewPage();
      if (url.pathname.startsWith("/ui/assets/")) return workspaceAsset(url.pathname);
    }
    return new Response(null, { status: 404 });
  };
}

const actionErrors = new Map([
  ["model_changed", 409],
  ["invalid_input", 400],
  ["decision_conflict", 409],
  ["record_conflict", 409],
  ["record_stale", 409],
  ["invalid_transition", 409],
  ["invalid_output", 500],
  ["host_access_denied", 403],
  ["host_rejected", 409],
  ["host_outcome_unverified", 502],
  ["host_unavailable", 503],
]);
