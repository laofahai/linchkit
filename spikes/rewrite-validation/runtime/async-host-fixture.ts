import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Actor, HostReader } from "../../../v2/sdk";
import type { Database } from "../../../v2/storage/database";
import { nativeRecords } from "../../../v2/storage/schema";

const models = {
  control: "async_host_fixture:control",
  dispatch: "async_host_fixture:dispatch",
  lookup: "async_host_fixture:lookup",
  request: "async_host_fixture:request",
  effect: "async_host_fixture:effect",
  record: "async_host_fixture:record",
} as const;

export const remoteId = 23;
export const remoteLabel = "Independent host record";

const input = z.object({ id: z.coerce.number().int().positive(), dispatchKey: z.string().min(1) });
type HostInput = z.infer<typeof input>;
export type HostFault = "confirm_together" | "wrong_record" | "wrong_key" | "denied";

function inModel(scope: string, model: string) {
  return and(eq(nativeRecords.scope, scope), eq(nativeRecords.model, model));
}

export function actorHeaders(actor: Actor) {
  assert(actor.principalId);
  return { "x-fixture-principal": actor.principalId };
}

export function fixtureReader(origin: URL): HostReader {
  return {
    async describe() {
      const response = await fetch(new URL("record/metadata", origin));
      assert(response.ok);
      return response.json();
    },
    read: async () => null,
    async readFor(actor, id) {
      const response = await fetch(new URL(`record?id=${id}`, origin), {
        headers: actorHeaders(actor),
      });
      if (response.status === 403 || response.status === 404) return null;
      assert(response.ok);
      return response.json();
    },
  };
}

export function asyncTestHost(database: Database, scope: string) {
  const bothConfirmations = Promise.withResolvers<void>();
  let confirmationCount = 0;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/record/metadata") {
        return Response.json([
          { name: "completed", label: "Completed", type: "boolean", required: true },
          { name: "name", label: "Name", type: "string", required: true },
        ]);
      }
      if (request.headers.get("x-fixture-principal") !== "operator") {
        return Response.json({ status: "access_denied" }, { status: 403 });
      }
      if (request.method === "GET" && url.pathname === "/record") {
        // A business field can already match for unrelated reasons. It cannot
        // establish the outcome of this specific request.
        const [record] = await database.orm
          .select()
          .from(nativeRecords)
          .where(
            and(
              inModel(scope, models.record),
              eq(nativeRecords.id, url.searchParams.get("id") ?? ""),
            ),
          );
        return record ? Response.json(record.values) : new Response(null, { status: 404 });
      }
      if (request.method === "POST" && url.pathname === "/submit") {
        const { id, dispatchKey } = input.parse(await request.json());
        await database.orm.transaction(async (tx) => {
          await tx.insert(nativeRecords).values({
            scope,
            model: models.dispatch,
            id: crypto.randomUUID(),
            values: { id, dispatchKey },
          });
          await tx
            .insert(nativeRecords)
            .values({
              scope,
              model: models.request,
              id: dispatchKey,
              values: { id, pending: true },
            })
            .onConflictDoNothing();
        });
        return Response.json({ status: "pending" }, { status: 202 });
      }
      if (request.method === "GET" && url.pathname === "/request") {
        const { id, dispatchKey } = input.parse(Object.fromEntries(url.searchParams));
        let waitForPeer = false;
        const reply = await database.orm.transaction(async (tx) => {
          await tx.insert(nativeRecords).values({
            scope,
            model: models.lookup,
            id: crypto.randomUUID(),
            values: { id, dispatchKey },
          });
          const [control] = await tx
            .select()
            .from(nativeRecords)
            .where(inModel(scope, models.control));
          const [record] = await tx
            .select()
            .from(nativeRecords)
            .where(and(inModel(scope, models.request), eq(nativeRecords.id, dispatchKey)));
          const fault = control?.values.fault;
          if (fault === "denied") return { status: "access_denied" };
          if (!record || record.values.id !== id) return { status: "unknown" };
          if (record.values.pending) return { status: "pending" };
          waitForPeer = fault === "confirm_together";
          return {
            status: "confirmed",
            id: fault === "wrong_record" ? id + 1 : id,
            dispatchKey:
              fault === "wrong_key"
                ? `${dispatchKey.slice(0, -1)}${dispatchKey.endsWith("a") ? "b" : "a"}`
                : dispatchKey,
            evidence: "Persisted independent host effect",
          };
        });
        // Keep both runtime advances in flight before either receives the proof.
        if (waitForPeer) {
          confirmationCount += 1;
          if (confirmationCount === 2) bothConfirmations.resolve();
          await bothConfirmations.promise;
        }
        return Response.json(reply, { status: reply.status === "access_denied" ? 403 : 200 });
      }
      return new Response(null, { status: 404 });
    },
  });
}

export async function seedHostRecord(database: Database, scope: string) {
  await database.orm.insert(nativeRecords).values({
    scope,
    model: models.record,
    id: String(remoteId),
    values: { completed: true, name: remoteLabel },
  });
}

export async function setFault(database: Database, scope: string, fault: HostFault) {
  await database.orm
    .insert(nativeRecords)
    .values({ scope, model: models.control, id: "fault", values: { fault } })
    .onConflictDoUpdate({
      target: [nativeRecords.scope, nativeRecords.model, nativeRecords.id],
      set: { values: { fault } },
    });
}

export async function finishHostRequest(database: Database, scope: string, request: HostInput) {
  const { id, dispatchKey } = request;
  await database.orm.transaction(async (tx) => {
    const [completed] = await tx
      .update(nativeRecords)
      .set({ values: { id, pending: false } })
      .where(and(inModel(scope, models.request), eq(nativeRecords.id, dispatchKey)))
      .returning({ stored: nativeRecords.id });
    assert(completed, "The host must commit its request before completing it");
    await tx.insert(nativeRecords).values({
      scope,
      model: models.effect,
      id: dispatchKey,
      values: { id, dispatchKey },
    });
  });
}

export async function hostActivity(database: Database, scope: string) {
  const read = async (model: string) => {
    const rows = await database.orm
      .select({ values: nativeRecords.values })
      .from(nativeRecords)
      .where(inModel(scope, model));
    return rows.map(({ values }) => input.parse(values));
  };
  const [dispatches, lookups, effects] = await Promise.all([
    read(models.dispatch),
    read(models.lookup),
    read(models.effect),
  ]);
  return { dispatches, lookups, effects };
}

export async function clearHostFixture(database: Database, scope: string) {
  for (const model of Object.values(models)) {
    await database.orm.delete(nativeRecords).where(inModel(scope, model));
  }
}
