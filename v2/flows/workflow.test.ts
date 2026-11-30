import { expect, test } from "bun:test";
import { type Actor, createRuntime, type Operation, registerEntityReader } from "../core";
import { installPackFactory } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const controls = ["start_flow_transfer", "advance_flow_transfer", "read_flow_transfer"] as const;
const steps = ["prepare_local", "dispatch_remote", "check_remote", "undo_local"];

const inputSchema = {
  type: "object",
  properties: { target: { type: "string", title: "目标", minLength: 1 } },
  required: ["target"],
  additionalProperties: false,
} as const;

test.skipIf(!url)(
  "flow fences dispatch, verifies unknown outcomes, and compensates a definite rejection",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const first = createDatabase(url);
    const peer = createDatabase(url);
    const actor: Actor = {
      scope: crypto.randomUUID(),
      id: "operator",
      principalId: "operator",
      kind: "session",
      grants: [...controls, ...steps],
    };
    const fixture = { local: 0, external: 0, undone: 0, observed: false };
    const gate = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const report = (id: string, output?: { complete: boolean }) => ({
      record: id,
      summary: "Verified fixture",
      findings: [],
      output,
    });
    const action = (
      name: string,
      execute: Extract<Operation, { execute: unknown }>["execute"],
    ): Operation => ({
      name,
      title: name,
      description: name,
      inputSchema,
      execute,
    });
    const verifier: Operation = {
      ...action("check_remote", async (_actor, args) =>
        report(String(args.target), { complete: fixture.observed }),
      ),
      outputSchema: {
        type: "object",
        properties: { complete: { type: "boolean", title: "Complete" } },
        required: ["complete"],
        additionalProperties: false,
      },
    };
    registerEntityReader(verifier);
    const factory = () => ({
      namespace: "flow_fixture",
      name: "Flow fixture",
      version: "1",
      operations: [
        action("prepare_local", async (_actor, args) => {
          fixture.local++;
          return report(String(args.target));
        }),
        action("dispatch_remote", async (_actor, args) => {
          fixture.external++;
          if (args.target === "reject") return { hostError: "host_rejected" };
          if (args.target === "accepted") return report(String(args.target));
          running.resolve();
          await gate.promise;
          return { hostError: "host_outcome_unverified" };
        }),
        verifier,
        action("undo_local", async (_actor, args) => {
          fixture.undone++;
          return report(String(args.target));
        }),
      ],
      flows: [
        {
          name: "transfer",
          title: "Transfer",
          description: "Prepare locally and complete remotely.",
          inputSchema,
          steps: [
            {
              action: "prepare_local",
              input: { target: { from: "target" } },
              compensate: { action: "undo_local", input: { target: { from: "target" } } },
            },
            {
              action: "dispatch_remote",
              input: { target: { from: "target" } },
              verify: {
                action: "check_remote",
                input: { target: { from: "target" } },
                field: "complete",
                equals: true,
              },
            },
          ],
        },
      ],
    });
    const ready = { request_key: "transfer-unknown", target: "send" };
    const advance = { request_key: ready.request_key };
    try {
      await migrateDatabase(first);
      const installed = (await installPackFactory(first, factory)).pack;
      const a = createRuntime(installed, actor);
      const limited = createRuntime(installed, {
        ...actor,
        grants: actor.grants.filter((grant) => grant !== "undo_local"),
      });
      expect(await limited.invoke(controls[0], ready)).toEqual({
        ok: false,
        error: "host_access_denied",
      });
      expect(await a.invoke(controls[0], ready)).toMatchObject({
        ok: true,
        report: { output: { status: "ready", nextAction: "prepare_local" } },
      });
      expect(await a.invoke(controls[0], { ...ready, target: "changed" })).toEqual({
        ok: false,
        error: "record_conflict",
      });
      expect(await a.invoke(controls[1], { ...advance, revision: 0 })).toMatchObject({
        ok: true,
        report: { output: { status: "ready", nextAction: "dispatch_remote" } },
      });
      expect(await a.invoke(controls[1], { ...advance, revision: 0 })).toMatchObject({
        ok: true,
        report: { output: { status: "ready", revision: 2 } },
      });
      expect(fixture.external).toBe(0);
      const inFlight = a.invoke(controls[1], { ...advance, revision: 2 });
      try {
        await running.promise;
        // A second runtime and connection can read the persisted intent, but not redispatch.
        const reinstalled = (await installPackFactory(peer, factory)).pack;
        const b = createRuntime(reinstalled, actor);
        expect(await b.invoke(controls[2], advance)).toMatchObject({
          ok: true,
          report: { output: { status: "awaiting_verification" } },
        });
        fixture.observed = true;
        expect(await b.invoke(controls[1], { ...advance, revision: 3 })).toMatchObject({
          ok: true,
          report: { output: { status: "awaiting_verification" } },
        });
        expect(fixture.external).toBe(1);
      } finally {
        gate.resolve();
        await inFlight;
        await first.close();
      }
      const restartedPack = (await installPackFactory(peer, factory)).pack;
      const restarted = createRuntime(restartedPack, actor);
      const changed = await installPackFactory(peer, () => ({ ...factory(), version: "2" }));
      const incompatible = createRuntime(changed.pack, actor);
      expect(await incompatible.invoke(controls[2], advance)).toMatchObject({
        ok: true,
        report: { output: { status: "model_changed" } },
      });
      expect(await incompatible.invoke(controls[1], { ...advance, revision: 4 })).toEqual({
        ok: false,
        error: "record_conflict",
      });
      const foreign = createRuntime(restartedPack, { ...actor, scope: crypto.randomUUID() });
      expect(await foreign.invoke(controls[2], advance)).toEqual({
        ok: false,
        error: "record_unavailable",
      });
      const delegate = createRuntime(restartedPack, { ...actor, id: "other", kind: "agent" });
      expect(await delegate.invoke(controls[2], advance)).toEqual({
        ok: false,
        error: "record_unavailable",
      });
      fixture.observed = true;
      const revoked = createRuntime(restartedPack, {
        ...actor,
        grants: actor.grants.filter((grant) => grant !== "dispatch_remote"),
      });
      expect(await revoked.invoke(controls[1], { ...advance, revision: 4 })).toEqual({
        ok: false,
        error: "host_access_denied",
      });
      expect(await restarted.invoke(controls[1], { ...advance, revision: 4 })).toMatchObject({
        ok: true,
        report: { output: { status: "completed" } },
      });
      expect(fixture.external).toBe(1);
      const rejection = { request_key: "transfer-rejected" };
      expect(await restarted.invoke(controls[0], { ...rejection, target: "reject" })).toMatchObject(
        { ok: true },
      );
      expect(await restarted.invoke(controls[1], { ...rejection, revision: 0 })).toMatchObject({
        ok: true,
      });
      expect(await restarted.invoke(controls[1], { ...rejection, revision: 2 })).toMatchObject({
        ok: true,
        report: { output: { status: "compensating", nextAction: "undo_local" } },
      });
      for (let delivery = 0; delivery < 2; delivery++) {
        expect(await restarted.invoke(controls[1], { ...rejection, revision: 4 })).toMatchObject({
          ok: true,
          report: { output: { status: "compensated" } },
        });
      }
      expect(fixture).toMatchObject({ local: 2, external: 2, undone: 1 });
      expect(await incompatible.invoke(controls[2], rejection)).toMatchObject({
        ok: true,
        report: { output: { status: "compensated", modelChanged: true } },
      });
      const accepted = { request_key: "transfer-accepted" };
      fixture.observed = false;
      expect(
        await restarted.invoke(controls[0], { ...accepted, target: "accepted" }),
      ).toMatchObject({ ok: true });
      expect(await restarted.invoke(controls[1], { ...accepted, revision: 0 })).toMatchObject({
        ok: true,
      });
      expect(await restarted.invoke(controls[1], { ...accepted, revision: 2 })).toMatchObject({
        ok: true,
        report: { output: { status: "awaiting_verification", canVerify: true } },
      });
      expect(fixture.external).toBe(3);
    } finally {
      gate.resolve();
      await Promise.allSettled([first.close(), peer.close()]);
    }
  },
);
