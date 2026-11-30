import { z } from "zod";
import { webHandler } from "./adapters/http";
import { remoteMcpHandler } from "./adapters/remote-mcp";
import { createConfigurationService } from "./background/configuration";
import { createProposalFollowup } from "./background/followup";
import { parseInvestigationRequest } from "./background/investigation";
import { createJobStore, JobKeyConflict } from "./background/jobs";
import { createFindingProposals, ProposalError } from "./background/proposals";
import { getReminders } from "./background/reminders";
import { withRuntimeSpan } from "./background/telemetry";
import type { HostReader } from "./connectors/host";
import { createHostReceiptLookup } from "./connectors/host-attempts";
import { type Actor, createRuntime, type IndustryPack } from "./core";
import { nativeCollection, nativeCollectionAccess, nativeInputRelations } from "./entities";
import { clearSessionCookie, createIdentityStore, IdentityError, sessionCookie } from "./identity";
import { identityPrincipals } from "./identity/schema";
import { actorScopeHeader, versionToken } from "./model-precondition";
import { runIdentifier } from "./releases/github";
import type { createReleaseVerifier } from "./releases/verify";
import type { Database } from "./storage/database";
import { storageState } from "./storage/readiness";
import { createRecordStore } from "./storage/records";
import {
  loginPage,
  redirect,
  signInDestination,
  workspaceAsset,
  workspacePage,
} from "./web-routing";

const jobInput = z.object({ key: z.string().regex(/^[a-zA-Z0-9_-]{1,90}$/), request: z.unknown() });

export function createLoginLimits() {
  return { active: 0, window: 0, attempts: new Map<string, number>() };
}

interface HostedOptions {
  generation?: string;
  nativeWriterReady?: () => Promise<boolean>;
  loginLimits?: ReturnType<typeof createLoginLimits>;
  database: Database;
  pack: IndustryPack;
  origin: URL;
  revision: string;
  host?: { scope: string; reader: HostReader };
  releases?: { scope: string; verifier: ReturnType<typeof createReleaseVerifier> };
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
function error(code: string, status: number) {
  return json({ ok: false, error: code }, status);
}
async function objectInput(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new IdentityError("invalid_input", "JSON request body is required");
  }
  try {
    return z.record(z.string(), z.unknown()).parse(await request.json());
  } catch {
    throw new IdentityError("invalid_input", "Invalid JSON request body");
  }
}

export function hostedHandler(options: HostedOptions) {
  const { database, pack, origin, revision } = options;
  const identity = createIdentityStore(database.orm, origin);
  const hostReceipt = createHostReceiptLookup(database, pack);
  const remoteMcp = remoteMcpHandler({
    identity,
    pack,
    origin,
    generation: options.generation,
    hostReceipt,
  });
  const jobs = createJobStore(database.client);
  const proposals = createFindingProposals(database);
  const resources = pack.configuration ?? [];
  const configuration = createConfigurationService(database, {
    namespace: pack.namespace ?? pack.name,
    version: pack.version,
    resources,
  });
  const followup = createProposalFollowup(database, configuration);
  const limits = options.loginLimits ?? createLoginLimits();
  const signInAttempts = limits.attempts;
  const restrictedActions = new Set(
    pack.operations
      .filter((operation) => operation.requiresHuman)
      .map((operation) => operation.name),
  );
  const delegable = new Set([
    ...pack.operations.map((operation) => operation.name),
    ...(pack.policyGrants ?? []),
  ]);
  const delegableActions = (actor: Actor) =>
    [...delegable].filter((grant) => actor.grants.includes(grant) && !restrictedActions.has(grant));

  async function route(request: Request) {
    const url = new URL(request.url);
    const { pathname } = url;
    const get = request.method === "GET";

    if (get && pathname === "/healthz") return json({ ok: true });
    if (get && pathname === "/readyz") {
      try {
        const state = await storageState(database);
        if (state !== "current") return error(`database_migrations_${state}`, 503);
        if (options.nativeWriterReady && !(await options.nativeWriterReady()))
          return error("model_changed", 503);
        await database.orm.select({ id: identityPrincipals.id }).from(identityPrincipals).limit(0);
        return json({ ok: true });
      } catch {
        return error("database_unavailable", 503);
      }
    }
    // Reverse proxies must preserve Host. Never derive the trusted origin from the request.
    if (url.host !== origin.host) return error("origin_mismatch", 403);
    if (pathname === "/mcp") return remoteMcp(request);
    if (get && pathname.startsWith("/ui/assets/")) return workspaceAsset(pathname);
    if (get && pathname === "/version")
      return json({
        application: pack.name,
        version: pack.version,
        revision,
        generation: options.generation,
      });
    if (!get && request.headers.has("origin") && request.headers.get("origin") !== origin.origin) {
      return error("origin_mismatch", 403);
    }
    if (request.method === "POST" && pathname === "/api/sign-in") {
      if (request.headers.get("origin") !== origin.origin) return error("origin_mismatch", 403);
      if (limits.active >= 4) return loginPage(url, 429);
      limits.active += 1;
      try {
        if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
          return error("invalid_input", 400);
        }
        const form = await request.formData();
        const organization = form.get("organization");
        const username = form.get("username");
        const window = Math.floor(Date.now() / 60_000);
        if (window !== limits.window) {
          limits.window = window;
          signInAttempts.clear();
        }
        if (
          typeof organization !== "string" ||
          typeof username !== "string" ||
          organization.length > 63 ||
          username.length > 63
        )
          return error("invalid_input", 400);
        const account = JSON.stringify([organization, username]);
        const attempts = signInAttempts.get(account) ?? 0;
        if (attempts >= 8 || (attempts === 0 && signInAttempts.size >= 4000)) {
          return loginPage(url, 429);
        }
        signInAttempts.set(account, attempts + 1);
        const session = await identity.signIn({
          organization,
          username,
          password: form.get("password"),
        });
        const { path, query } = signInDestination(url);
        return session
          ? redirect(
              sessionCookie(session, { origin }),
              path + (query.size ? `?${query.toString()}` : ""),
            )
          : loginPage(url, 401);
      } finally {
        limits.active -= 1;
      }
    }
    const actor = await identity.authenticate(request);
    if (!actor) {
      if (get && ["/", "/definition", "/investigations", "/account"].includes(pathname))
        return loginPage(url);
      return error("authentication_required", 401);
    }
    if (!get && actor.kind === "session" && request.headers.get("origin") !== origin.origin) {
      return error("origin_mismatch", 403);
    }
    if (get && (pathname === "/" || pathname === "/definition")) return workspacePage();
    if (get && (pathname === "/account" || pathname === "/investigations")) {
      if (actor.kind !== "session") return error("permission_denied", 403);
      return workspacePage(
        pathname === "/investigations" && !actor.grants.includes("investigate") ? 403 : 200,
      );
    }
    if (get && pathname === "/api/model/version")
      return json({ version: pack.version, generation: options.generation });
    if (get && pathname === "/api/model/composition") {
      if (actor.kind !== "session" || actor.role !== "admin")
        return error("permission_denied", 403);
      return pack.composition
        ? json({ version: pack.version, generation: options.generation, ...pack.composition })
        : error("composition_unavailable", 404);
    }
    if (get && pathname === "/api/skill") {
      if (actor.kind !== "session") return error("permission_denied", 403);
      return new Response(
        Bun.file(new URL("./agent-skills/linchkit-runtime/SKILL.md", import.meta.url)),
        {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": 'attachment; filename="SKILL.md"',
          },
        },
      );
    }
    if (get && pathname === "/api/session")
      return json({
        organization: actor.scope,
        principalId: actor.principalId,
        kind: actor.kind,
        supportsProposalFollowup: true,
        canInvestigate: actor.grants.includes("investigate"),
        canApplyConfiguration:
          actor.kind === "session" &&
          actor.grants.includes("investigate") &&
          actor.grants.includes("apply_organization_configuration"),
        reviewTargets: ["organization", "host", "linchkit"].filter(
          (target) =>
            actor.kind === "session" && actor.grants.includes(`review_${target}_proposal`),
        ),
        role: actor.role,
        delegableActions: delegableActions(actor),
      });
    if (request.method === "POST" && pathname === "/api/sign-out") {
      if (actor.kind !== "session") return error("permission_denied", 403);
      await identity.signOut(request);
      return redirect(clearSessionCookie({ origin }));
    }
    if (get && pathname === "/api/delegations")
      return json(
        await identity.listDelegations(actor, url.searchParams.get("cursor") ?? undefined),
      );
    if (get && pathname.startsWith("/api/host-attempts/")) {
      const [operation, key, extra] = pathname.slice("/api/host-attempts/".length).split("/");
      const receipt =
        operation && key && extra === undefined && (await hostReceipt(actor, operation, key));
      return receipt ? json(receipt) : error("receipt_unavailable", 404);
    }
    if (request.method === "POST" && pathname === "/api/delegations") {
      const input = await objectInput(request);
      const allowed = new Set<unknown>(delegableActions(actor));
      if (Array.isArray(input.grants) && input.grants.some((grant) => !allowed.has(grant)))
        return error("permission_denied", 403);
      return json(await identity.createDelegation(actor, input), 201);
    }
    if (request.method === "DELETE" && pathname.startsWith("/api/delegations/")) {
      const revoked = await identity.revokeDelegation(
        actor,
        pathname.slice("/api/delegations/".length),
      );
      return revoked ? json({ ok: true }) : error("delegation_unavailable", 404);
    }
    if (pathname === "/api/jobs" && request.method === "POST") {
      if (
        actor.kind !== "session" ||
        actor.role !== "admin" ||
        !actor.grants.includes("investigate")
      ) {
        return error("permission_denied", 403);
      }
      const { key, request: input } = jobInput.parse(await objectInput(request));
      let investigation: ReturnType<typeof parseInvestigationRequest>;
      try {
        investigation = parseInvestigationRequest(input);
      } catch {
        return error("invalid_input", 400);
      }
      const job = await jobs.enqueue({
        organization: actor.scope,
        key: `manual:${key}`,
        request: investigation,
      });
      return json(job, 202);
    }
    if (get && pathname === "/api/jobs") {
      if (!actor.grants.includes("investigate")) return error("permission_denied", 403);
      return json(await jobs.recent(actor.scope));
    }
    if (get && pathname === "/api/configuration") {
      if (!actor.grants.includes("investigate")) return error("permission_denied", 403);
      const values = await Promise.all(
        resources.map(async (item) => ({
          ...item,
          ...(await configuration.read(actor.scope, item.resource)),
        })),
      );
      return json({ resources: values });
    }
    if (get && pathname === "/api/reminders")
      return json({ reminders: await getReminders(database, pack, actor) });
    const followupRoute =
      /^\/api\/proposals\/(finding-[a-f0-9]{64})\/(followup|delivery|outcome)$/.exec(pathname);
    if (followupRoute?.[1]) {
      const [, id, action] = followupRoute;
      if (get && action === "followup") return json(await followup.get(actor, id));
      if (request.method === "POST" && action === "delivery")
        return json(await followup.deliver(actor, id, await objectInput(request)));
      if (request.method === "POST" && action === "outcome")
        return json(await followup.review(actor, id, await objectInput(request)));
    }
    const executionRoute = /^\/api\/proposals\/(finding-[a-f0-9]{64})\/(apply|execution)$/.exec(
      pathname,
    );
    if (executionRoute?.[1]) {
      const id = executionRoute[1];
      if (request.method === "POST" && executionRoute[2] === "apply") {
        z.strictObject({}).parse(await objectInput(request));
        return json(await configuration.apply(actor, id));
      }
      if (get && executionRoute[2] === "execution") {
        const proposal = await proposals.get(actor, id);
        const receipt = await configuration.receipt(actor.scope, id);
        const exists = resources.some((r) => r.resource === proposal.change.resource);
        const current =
          proposal.change.operation && exists
            ? await configuration.read(actor.scope, proposal.change.resource)
            : null;
        return json({ receipt, current });
      }
    }
    const jobProposals = /^\/api\/jobs\/([a-f0-9-]+)\/proposals$/.exec(pathname);
    if (jobProposals?.[1]) {
      if (get) return json(await proposals.list(actor, jobProposals[1]));
      if (request.method === "POST")
        return json(
          await proposals.propose(actor, jobProposals[1], await objectInput(request)),
          201,
        );
    }
    const decisionRoute = /^\/api\/proposals\/([^/]+)\/decision$/.exec(pathname);
    if (request.method === "POST" && decisionRoute?.[1]) {
      const { decision } = z
        .strictObject({ decision: z.enum(["approved", "rejected"]) })
        .parse(await objectInput(request));
      return json(await proposals.decide(actor, decisionRoute[1], decision));
    }
    if (get && pathname.startsWith("/api/jobs/")) {
      if (!actor.grants.includes("investigate")) return error("permission_denied", 403);
      const job = await jobs.get(actor.scope, pathname.slice("/api/jobs/".length));
      return job ? json(job) : error("job_unavailable", 404);
    }
    if (get && pathname.startsWith("/api/relations/")) {
      const match = /^\/api\/relations\/([a-z][a-z0-9_]*)\/([a-z][a-z0-9_]*)$/.exec(pathname);
      const op = match && pack.operations.find((item) => item.name === match[1]);
      const relation = op && nativeInputRelations(op)?.find((r) => r.field === match?.[2]);
      const host = options.host;
      if (
        !op ||
        !relation ||
        !host ||
        host.scope !== actor.scope ||
        !actor.principalId ||
        !actor.grants.includes(op.name) ||
        !actor.grants.includes(`read_${relation.to}`)
      )
        return error("operation_unavailable", 404);
      if (!host.reader.searchFor) return error("search_unavailable", 501);
      const text = (url.searchParams.get("q") ?? "").trim();
      if (text.length > 128) return error("invalid_input", 400);
      try {
        const rows = await host.reader.searchFor(actor, {
          field: relation.hostField,
          text,
          limit: 20,
        });
        const result = z
          .array(z.object({ id: z.number().int().positive().safe(), label: z.string() }))
          .max(20)
          .parse(rows);
        return json({ options: result });
      } catch {
        return error("host_unavailable", 503);
      }
    }
    if (get && pathname.startsWith("/api/collections/")) {
      const name = pathname.slice("/api/collections/".length);
      const runtime = createRuntime(pack, actor);
      const op = pack.operations.find((item) => item.name === name);
      const collection = op && nativeCollection(op);
      const tool = runtime.catalog.find((item) => item.name === name);
      if (!op || !collection || !tool) return error("operation_unavailable", 404);
      const cursor = url.searchParams.get("cursor");
      if (cursor !== null && (!cursor || cursor.length > 256)) return error("invalid_input", 400);
      const selected = url.searchParams.get("state");
      const state = collection.initialState;
      const labels = state && tool.outputSchema?.properties[state.field]?.["x-value-labels"];
      if (selected !== null && (!state || !labels || !Object.hasOwn(labels, selected)))
        return error("invalid_input", 400);
      const { ids, nextCursor } = await createRecordStore(database).list({
        scope: actor.scope,
        model: collection.model,
        cursor,
        access: nativeCollectionAccess(op, actor),
        state: state && selected ? { ...state, value: selected } : undefined,
      });
      const results = await Promise.all(ids.map((id) => runtime.invoke(name, { id })));
      const records = [];
      for (const result of results) {
        if (result.ok) records.push(result.report.output);
        else if (result.error !== "record_unavailable") return error(result.error, 500);
      }
      return json({ records, nextCursor });
    }
    if (get && pathname.startsWith("/api/host/")) {
      const host = options.host;
      if (!host || host.scope !== actor.scope || !actor.grants.includes("host_read"))
        return error("operation_unavailable", 404);
      if (pathname === "/api/host/model") return json(await host.reader.describe());
      if (pathname.startsWith("/api/host/records/")) {
        const id = pathname.slice("/api/host/records/".length);
        if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)))
          return error("record_unavailable", 404);
        const row = host.reader.readFor
          ? await host.reader.readFor(actor, Number(id))
          : await host.reader.read(Number(id));
        return row ? json(row) : error("record_unavailable", 404);
      }
    }
    if (request.method === "POST" && pathname === "/api/releases/verify") {
      const target = options.releases;
      if (
        !target ||
        actor.scope !== target.scope ||
        actor.kind !== "session" ||
        actor.role !== "admin" ||
        !actor.grants.includes("verify_release")
      ) {
        return error("operation_unavailable", 404);
      }
      const { run } = z
        .object({ run: z.string().regex(runIdentifier) })
        .parse(await objectInput(request));
      const result = await target.verifier.verify({ scope: actor.scope, actor: actor.id, run });
      return result ? json(result) : error("release_not_confirmed", 409);
    }
    const actorScope = actor.kind === "session" ? `${actor.scope}/${actor.principalId}` : undefined;
    if (request.method === "POST" && pathname.startsWith("/api/actions/")) {
      const expectedActor = request.headers.get(actorScopeHeader);
      if (expectedActor !== null && expectedActor !== actorScope)
        return error("identity_changed", 409);
      const expected = request.headers.get("X-LinchKit-Generation");
      const expectedVersion = request.headers.get("X-LinchKit-Model-Version");
      if (
        (expected !== null && expected !== options.generation) ||
        (expectedVersion !== null &&
          (options.generation !== undefined || expectedVersion !== versionToken(pack.version)))
      )
        return error("model_changed", 409);
    }
    return webHandler(createRuntime(pack, actor), {
      origin,
      generation: options.generation,
      actorScope,
    })(request);
  }
  return async (request: Request) => {
    const id = crypto.randomUUID();
    let response: Response;
    try {
      response = await withRuntimeSpan(
        "linchkit.http",
        { "request.id": id, "http.request.method": request.method },
        () => route(request),
      );
    } catch (cause) {
      if (cause instanceof IdentityError)
        response = error(cause.code, cause.code === "permission_denied" ? 403 : 400);
      else if (cause instanceof z.ZodError) response = error("invalid_input", 400);
      else if (cause instanceof ProposalError) response = error(cause.code, cause.status);
      else if (cause instanceof JobKeyConflict) response = error("job_key_conflict", 409);
      else {
        console.error(JSON.stringify({ event: "request_failed", requestId: id }));
        response = error("internal_error", 500);
      }
    }
    response.headers.set("X-Request-Id", id);
    if (
      !(
        response.ok &&
        request.method === "GET" &&
        new URL(request.url).pathname.startsWith("/ui/assets/")
      )
    ) {
      response.headers.set("Cache-Control", "no-store");
    }
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  };
}
