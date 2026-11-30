import { expect, test } from "bun:test";
import { createHostRecordAction } from "../connectors/actions";
import { createHostReceiptLookup } from "../connectors/host-attempts";
import { type Actor, createRuntime, type Operation, registerEntityReader } from "../core";
import { installPackFactory, type PackEnvironment } from "../installed";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import type { FlowDefinition } from "./definition";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const controls = [
  "start_flow_transfer",
  "read_flow_transfer",
  "advance_flow_transfer",
  "takeover_flow_transfer",
];

test.skipIf(!url)(
  "only the owning human can take over its delegated flow at a confirmed boundary",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const peer = createDatabase(url);
    const calls: string[] = [];
    const gated = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const schema = {
      type: "object",
      properties: { name: { type: "string", title: "Name" } },
      required: ["name"],
      additionalProperties: false,
    } as const;
    const write = (name: string): Operation => ({
      name,
      title: name,
      description: name,
      inputSchema: schema,
      async execute(actor, input) {
        calls.push(`${name}/${actor.id}`);
        if (input.name === "uncertain") {
          entered.resolve();
          await gated.promise;
          return { hostError: "host_outcome_unverified" };
        }
        return { record: String(input.name), summary: "Written", findings: [] };
      },
    });
    const verify: Operation = {
      name: "check_transfer",
      title: "Verify the transfer",
      description: "Read the final status.",
      inputSchema: schema,
      outputSchema: {
        ...schema,
        properties: { complete: { type: "boolean", title: "Complete" } },
        required: ["complete"],
      },
      async execute() {
        return { record: "ready", summary: "Verified", findings: [], output: { complete: true } };
      },
    };
    registerEntityReader(verify);
    const factory = () => ({
      name: "Flow takeover fixture",
      version: "1",
      namespace: "flow_takeover_fixture",
      operations: [write("prepare_transfer"), write("finish_transfer"), verify],
      flows: [
        {
          name: "transfer",
          title: "Transfer",
          description: "Transfer a two-step flow.",
          inputSchema: schema,
          steps: [
            { action: "prepare_transfer", input: { name: { from: "name" } } },
            {
              action: "finish_transfer",
              input: { name: { from: "name" } },
              verify: {
                action: verify.name,
                input: { name: { from: "name" } },
                field: "complete",
                equals: true,
              },
            },
          ],
        } satisfies FlowDefinition,
      ],
    });
    const grants = [...controls, "prepare_transfer", "finish_transfer", verify.name];
    const actor: Actor = {
      scope: crypto.randomUUID(),
      kind: "session",
      id: "human",
      principalId: "human",
      grants,
    };
    try {
      await migrateDatabase(database);
      const a = (await installPackFactory(database, factory)).pack;
      const b = (await installPackFactory(peer, factory)).pack;
      const agent = createRuntime(a, { ...actor, kind: "agent", id: "delegation" });
      const human = createRuntime(b, actor);
      const peerHuman = createRuntime(a, actor);
      expect(agent.catalog.map((op) => op.name)).not.toContain("takeover_flow_transfer");
      const key = { request_key: "case" };
      expect(await agent.invoke("start_flow_transfer", { ...key, name: "ready" })).toMatchObject({
        ok: true,
      });
      expect(await agent.invoke("advance_flow_transfer", { ...key, revision: 0 })).toMatchObject({
        ok: true,
      });
      const limited = createRuntime(b, {
        ...actor,
        grants: grants.filter((grant) => grant !== "takeover_flow_transfer"),
      });
      expect(await limited.invoke("read_flow_transfer", key)).toEqual({
        ok: false,
        error: "record_unavailable",
      });
      for (const missing of ["advance_flow_transfer", verify.name]) {
        const partial = createRuntime(b, {
          ...actor,
          grants: grants.filter((grant) => grant !== missing),
        });
        expect(await partial.invoke("read_flow_transfer", key)).toMatchObject({
          report: { output: { canTakeover: false } },
        });
        expect(await partial.invoke("takeover_flow_transfer", { ...key, revision: 2 })).toEqual({
          ok: false,
          error: "invalid_transition",
        });
      }
      for (const other of [
        { ...actor, principalId: "other", id: "other" },
        { ...actor, scope: crypto.randomUUID() },
      ]) {
        const unauthorized = createRuntime(b, other);
        expect(
          await unauthorized.invoke("takeover_flow_transfer", { ...key, revision: 2 }),
        ).toEqual({
          ok: false,
          error: "record_unavailable",
        });
      }
      expect(await human.invoke("read_flow_transfer", key)).toMatchObject({
        ok: true,
        report: { output: { canTakeover: true, ownedByCaller: false, revision: 2 } },
      });
      expect(await human.invoke("advance_flow_transfer", { ...key, revision: 2 })).toEqual({
        ok: false,
        error: "record_unavailable",
      });
      expect(await human.invoke("takeover_flow_transfer", { ...key, revision: 0 })).toEqual({
        ok: false,
        error: "record_stale",
      });
      expect(await human.invoke("takeover_flow_transfer", { ...key, revision: 2 })).toMatchObject({
        ok: true,
        report: { output: { ownedByCaller: true, revision: 3, takenOver: true } },
      });
      expect(await peerHuman.invoke("takeover_flow_transfer", { ...key, revision: 3 })).toEqual({
        ok: false,
        error: "invalid_transition",
      });
      expect(await agent.invoke("advance_flow_transfer", { ...key, revision: 3 })).toEqual({
        ok: false,
        error: "record_unavailable",
      });
      const withoutVerifier = createRuntime(b, {
        ...actor,
        grants: grants.filter((grant) => grant !== verify.name),
      });
      expect(
        await withoutVerifier.invoke("advance_flow_transfer", { ...key, revision: 3 }),
      ).toEqual({
        ok: false,
        error: "host_access_denied",
      });
      expect(calls).toEqual(["prepare_transfer/delegation"]);
      expect(await human.invoke("advance_flow_transfer", { ...key, revision: 3 })).toMatchObject({
        ok: true,
        report: { output: { status: "completed" } },
      });
      expect(calls).toEqual(["prepare_transfer/delegation", "finish_transfer/human"]);

      const unknown = { request_key: "unknown" };
      await agent.invoke("start_flow_transfer", { ...unknown, name: "uncertain" });
      const inFlight = agent.invoke("advance_flow_transfer", { ...unknown, revision: 0 });
      try {
        await entered.promise;
        expect(await human.invoke("read_flow_transfer", unknown)).toMatchObject({
          report: { output: { canTakeover: false, status: "awaiting_verification", revision: 1 } },
        });
        expect(await human.invoke("takeover_flow_transfer", { ...unknown, revision: 1 })).toEqual({
          ok: false,
          error: "invalid_transition",
        });
      } finally {
        gated.resolve();
        await inFlight;
      }
      expect(await human.invoke("takeover_flow_transfer", { ...unknown, revision: 2 })).toEqual({
        ok: false,
        error: "invalid_transition",
      });
      expect(calls.filter((entry) => entry.startsWith("prepare_transfer"))).toHaveLength(2);

      const competing = { request_key: "competing" };
      await agent.invoke("start_flow_transfer", { ...competing, name: "competing" });
      const [dispatch, take] = await Promise.all([
        agent.invoke("advance_flow_transfer", { ...competing, revision: 0 }),
        peerHuman.invoke("takeover_flow_transfer", { ...competing, revision: 0 }),
      ]);
      const ready = await human.invoke("read_flow_transfer", competing);
      expect(ready.ok).toBe(true);
      if (take.ok) {
        expect(dispatch.ok).toBe(false);
        expect(ready).toMatchObject({ report: { output: { ownedByCaller: true, revision: 1 } } });
      } else {
        expect(dispatch.ok).toBe(true);
        expect(ready).toMatchObject({ report: { output: { ownedByCaller: false, revision: 2 } } });
      }
    } finally {
      gated.resolve();
      await Promise.allSettled([database.close(), peer.close()]);
    }
  },
);

test.skipIf(!url)(
  "takeover and the original host retry cannot both acquire execution",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    let writes = 0;
    let agentHostReady = false;
    let pauseAgentWrite = false;
    let verifierReady = false;
    let verifications = 0;
    let rejectNext = false;
    const agentEntered = Promise.withResolvers<void>();
    const releaseAgent = Promise.withResolvers<void>();
    const host = {
      scope,
      reader: {
        async describe() {
          return [];
        },
        async read() {
          return null;
        },
      },
      actions: {
        async write(actor: Actor) {
          if (actor.kind === "agent" && !agentHostReady)
            return { hostError: "host_unavailable" as const };
          if (actor.kind === "agent" && pauseAgentWrite) {
            agentEntered.resolve();
            await releaseAgent.promise;
          }
          writes++;
          return { evidence: "The original host independently confirmed the write." };
        },
      },
    };
    const empty = {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    } as const;
    const verifier: Operation = {
      name: "confirm_external",
      title: "Confirm external record",
      description: "Read the independent completion flag.",
      inputSchema: empty,
      outputSchema: {
        ...empty,
        properties: { complete: { type: "boolean", title: "Complete" } },
        required: ["complete"],
      },
      async execute() {
        verifications++;
        return { record: "1", summary: "Read", findings: [], output: { complete: verifierReady } };
      },
    };
    registerEntityReader(verifier);
    const writeStep = { action: "write_remote", input: { id: 1 } } as const;
    const flow: FlowDefinition = {
      name: "retry",
      title: "Retry",
      description: "Perform a scoped write.",
      inputSchema: empty,
      steps: [writeStep, { action: "finalize", input: {} }],
    };
    const factory = (environment: PackEnvironment) => ({
      name: "Transfer retry",
      version: "1",
      operations: [
        createHostRecordAction({
          environment,
          binding: "write",
          name: "write_remote",
          title: "Write",
          description: "Write one record.",
        }),
        verifier,
        {
          name: "finalize",
          title: "Finalize",
          description: "Finish the flow.",
          inputSchema: empty,
          async execute() {
            if (rejectNext) return { hostError: "host_rejected" as const };
            return { record: "1", summary: "Finalized", findings: [] };
          },
        },
      ],
      flows: [
        flow,
        {
          ...flow,
          name: "retry_checked",
          steps: [
            {
              ...writeStep,
              verify: { action: verifier.name, input: {}, field: "complete", equals: true },
              compensate: { action: writeStep.action, input: { id: 2 } },
            },
            ...flow.steps.slice(1),
          ],
        } satisfies FlowDefinition,
      ],
    });
    try {
      await migrateDatabase(database);
      const { pack } = await installPackFactory(database, factory, host);
      const actor: Actor = {
        scope,
        kind: "session",
        id: "human",
        principalId: "human",
        grants: pack.operations.map((op) => op.name),
      };
      const human = createRuntime(pack, actor);
      const delegated = { ...actor, kind: "agent", id: "delegate" } as const;
      const agent = createRuntime(pack, delegated);
      const lookupReceipt = createHostReceiptLookup(database, pack);
      async function originalKey(args: { request_key: string }, name = "retry") {
        expect(await agent.invoke(`start_flow_${name}`, args)).toMatchObject({ ok: true });
        const rejected = await agent.invoke(`advance_flow_${name}`, { ...args, revision: 0 });
        expect(rejected).toMatchObject({
          report: {
            output: { status: "ready", revision: 2, receipts: [{ status: "not_dispatched" }] },
          },
        });
        const output = rejected.ok ? rejected.report.output : null;
        const receipts =
          output && typeof output === "object" && "receipts" in output && output.receipts;
        const receipt: unknown = Array.isArray(receipts) ? receipts[0] : null;
        if (
          !receipt ||
          typeof receipt !== "object" ||
          !("hostRequestKey" in receipt) ||
          typeof receipt.hostRequestKey !== "string"
        ) {
          throw new Error("Expected the original host attempt key");
        }
        return { id: 1, request_key: receipt.hostRequestKey };
      }
      const args = { request_key: "same-intent" };
      const old = await originalKey(args);
      expect(await human.invoke("takeover_flow_retry", { ...args, revision: 2 })).toMatchObject({
        ok: true,
      });
      agentHostReady = true;
      expect(await lookupReceipt(delegated, "write_remote", old.request_key)).toMatchObject({
        status: "not_dispatched",
        retryAllowed: false,
      });
      expect(await agent.invoke("write_remote", old)).toEqual({
        ok: false,
        error: "host_access_denied",
      });
      expect(writes).toBe(0);
      const continued = await human.invoke("advance_flow_retry", { ...args, revision: 3 });
      expect(continued).toMatchObject({
        report: { output: { status: "ready", revision: 5, receipts: [{ status: "applied" }] } },
      });
      expect(writes).toBe(1);
      expect(await agent.invoke("advance_flow_retry", { ...args, revision: 5 })).toMatchObject({
        error: "record_unavailable",
      });

      agentHostReady = false;
      const retryFirst = { request_key: "retry-first" };
      const retry = await originalKey(retryFirst);
      agentHostReady = true;
      pauseAgentWrite = true;
      const original = agent.invoke("write_remote", retry);
      try {
        await Promise.race([agentEntered.promise, original]);
        expect(await lookupReceipt(delegated, "write_remote", retry.request_key)).toMatchObject({
          status: "pending",
        });
        expect(await human.invoke("takeover_flow_retry", { ...retryFirst, revision: 2 })).toEqual({
          ok: false,
          error: "host_outcome_unverified",
        });
      } finally {
        releaseAgent.resolve();
      }
      expect(await original).toMatchObject({
        ok: true,
        report: { output: { verified: true } },
      });
      expect(
        await human.invoke("takeover_flow_retry", { ...retryFirst, revision: 2 }),
      ).toMatchObject({
        ok: true,
        report: {
          output: {
            ownedByCaller: true,
            takenOver: true,
            revision: 3,
            receipts: [{ status: "applied", hostRequestKey: retry.request_key }],
          },
        },
      });
      expect(
        await human.invoke("advance_flow_retry", { ...retryFirst, revision: 3 }),
      ).toMatchObject({
        report: { output: { status: "completed", revision: 5 } },
      });
      expect(writes).toBe(2);

      agentHostReady = false;
      const verifyFirst = { request_key: "requires-verification" };
      const verify = await originalKey(verifyFirst, "retry_checked");
      agentHostReady = true;
      expect(await agent.invoke("write_remote", verify)).toMatchObject({ ok: true });
      expect(
        await human.invoke("takeover_flow_retry_checked", { ...verifyFirst, revision: 2 }),
      ).toMatchObject({
        report: { output: { ownedByCaller: true, status: "awaiting_verification", revision: 3 } },
      });
      expect(verifications).toBe(0);
      expect(
        await human.invoke("advance_flow_retry_checked", { ...verifyFirst, revision: 3 }),
      ).toMatchObject({ report: { output: { status: "awaiting_verification", revision: 3 } } });
      verifierReady = true;
      expect(
        await human.invoke("advance_flow_retry_checked", { ...verifyFirst, revision: 3 }),
      ).toMatchObject({
        report: { output: { status: "ready", revision: 4, receipts: [{ status: "applied" }] } },
      });
      expect(verifications).toBe(2);
      expect(writes).toBe(3);
      rejectNext = true;
      expect(
        await human.invoke("advance_flow_retry_checked", { ...verifyFirst, revision: 4 }),
      ).toMatchObject({ report: { output: { status: "compensating", revision: 6 } } });
      expect(
        await human.invoke("advance_flow_retry_checked", { ...verifyFirst, revision: 6 }),
      ).toMatchObject({ report: { output: { status: "compensated", revision: 8 } } });
      expect(writes).toBe(4);
    } finally {
      releaseAgent.resolve();
      await database.close();
    }
  },
);
