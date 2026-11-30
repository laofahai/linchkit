import { createHash } from "node:crypto";
import {
  createHostAttemptLookup,
  createHostAttemptReconciler,
  expectedHostAttemptFingerprint,
  isCorrelatedHostOperation,
} from "../connectors/host-attempts";
import {
  type ActionValue,
  type Actor,
  createRuntime,
  type IndustryPack,
  type Operation,
  registerEntityReader,
  validFields,
} from "../core";
import { isHostRequestKey } from "../host-attempt-receipt";
import { actorForNativeFlowCreate } from "../native-create";
import { NativePreparationStale } from "../native-mutations";
import type { Database } from "../storage/database";
import { flowRuns } from "../storage/schema";
import { type CompiledFlow, resolveInput, validStaticInput } from "./definition";
import { nativeFlowActions, nativeStepResult } from "./native-atomic";
import {
  atomicFlowSignature,
  canAttemptTakeover,
  currentEffect,
  describe,
  type Effect,
  recoveredFlowSignature,
  sameFlowContract,
} from "./report";
import {
  bindStepInput,
  captureHostReceipt,
  captureStepOutput,
  currentReceipt,
  hasEffectGrants,
  hasOutputGrants,
  isHostDispatch,
  isPending,
  matches,
} from "./results";
import { createFlowStore, type FlowRun as Run, type FlowRunIdentity as RunIdentity } from "./store";
import { finish, storeReceipt } from "./transitions";
import { type FlowReceipt, type FlowState, hostDispatchInterrupted } from "./types";

type Runtime = ReturnType<typeof createRuntime>;

const requestKey = { type: "string", title: "流程请求编号", minLength: 1 } as const;
const keyInput = {
  type: "object",
  required: ["request_key"],
  properties: { request_key: requestKey },
  additionalProperties: false,
} as const;

const revisionInput = {
  ...keyInput,
  required: ["request_key", "revision"],
  properties: {
    ...keyInput.properties,
    revision: { type: "integer", title: "流程版本", minimum: 0 },
  },
} as const;

const digest = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function readyForHostRetry(state: FlowState, flow: CompiledFlow, receipt: FlowReceipt) {
  return finish(
    state,
    flow,
    { ...receipt, hostAttemptNumber: (receipt.hostAttemptNumber ?? 0) + 1 },
    "not_dispatched",
    hostDispatchInterrupted,
  );
}

async function satisfiesVerification(
  runtime: Runtime,
  effect: Effect,
  state: FlowState,
  flow: CompiledFlow,
) {
  const verify = effect.verify;
  if (!verify) return true;
  if (!hasOutputGrants(flow, verify, new Set(runtime.catalog.map((item) => item.name))))
    return false;
  try {
    const observed = await runtime.invoke(verify.action, bindStepInput(flow, state, verify));
    return observed.ok && matches(observed.report, verify.field, verify.equals);
  } catch {
    return false;
  }
}

const nativePrecommit = new Set([
  "record_unavailable",
  "record_conflict",
  "record_stale",
  "invalid_transition",
]);

function resultStatus(effect: Effect, outcome: Awaited<ReturnType<Runtime["invoke"]>>) {
  if (outcome.ok)
    return effect.hostWrite && !matches(outcome.report, "verified", true) ? "unknown" : "applied";
  if (outcome.error === "host_unavailable") return "not_dispatched";
  return outcome.error === "host_access_denied" ||
    outcome.error === "host_rejected" ||
    (effect.native && nativePrecommit.has(outcome.error))
    ? "rejected"
    : "unknown";
}

export function flowOperations(
  database: Database,
  pack: IndustryPack,
  flow: CompiledFlow,
): Operation[] {
  const lookupHostAttempt = createHostAttemptLookup(database, pack);
  const reconcileHostAttempt = createHostAttemptReconciler(database, pack);
  const operations = new Map(pack.operations.map((operation) => [operation.name, operation]));
  const identity = (actor: Actor, key: ActionValue | undefined): RunIdentity | null =>
    actor.kind && actor.id && actor.principalId && isHostRequestKey(key)
      ? {
          scope: actor.scope,
          namespace: pack.namespace ?? pack.name,
          flow: flow.name,
          key,
          principal: actor.principalId,
          invokedBy: actor.id,
        }
      : null;

  const { load, replace, takeover, recoverUnclaimedHost, commitNative } = createFlowStore(database);
  const native = nativeFlowActions(pack, flow);
  const nativeSignature = atomicFlowSignature(flow.signature, native.usesLinked);
  const recoveredSignature = (run: Run) =>
    native.usesLinked || run.signature === nativeSignature
      ? nativeSignature
      : recoveredFlowSignature(flow.signature);
  const takeoverName = `takeover_flow_${flow.name}`;
  const advanceName = `advance_flow_${flow.name}`;
  const canInspectDelegatedRun = (actor: Actor) =>
    actor.kind === "session" &&
    actor.id === actor.principalId &&
    actor.grants.includes(takeoverName);

  function expectedHostFingerprint(effect: Effect, state: FlowState) {
    const operation = operations.get(effect.action);
    return (
      operation &&
      expectedHostAttemptFingerprint(operation, pack.version, bindStepInput(flow, state, effect))
    );
  }

  async function resultAfter(run: Run, state: FlowState) {
    const saved = (await replace(run, state)) ?? (await load(run));
    return saved ? describe(saved, flow) : null;
  }

  const read: Operation = {
    name: `read_flow_${flow.name}`,
    flowView: { name: flow.name, title: flow.title, role: "read" },
    title: `查看${flow.title}`,
    description: "按请求编号读取当前流程及已记录的步骤。",
    inputSchema: keyInput,
    async execute(actor, args) {
      const id = identity(actor, args.request_key);
      if (!id) return { invalidInput: true };
      const run = await load(id);
      if (run) return describe(run, flow);
      if (!canInspectDelegatedRun(actor)) return null;
      const delegated = await load(id, true);
      if (!delegated) return null;
      const receipt = currentReceipt(delegated.state);
      let canTakeover = canAttemptTakeover(actor, delegated, flow);
      if (canTakeover && isHostDispatch(receipt)) {
        const owner = { ...actor, kind: "agent" as const, id: delegated.invokedBy };
        canTakeover = !(await lookupHostAttempt(owner, receipt.action, receipt.hostRequestKey));
      }
      return describe(delegated, flow, {
        ownedByCaller: delegated.invokedBy === id.invokedBy,
        canTakeover,
      });
    },
  };

  registerEntityReader(read);
  return [
    {
      name: `start_flow_${flow.name}`,
      flowView: { name: flow.name, title: flow.title, role: "start" },
      title: `登记${flow.title}`,
      description: flow.description,
      inputSchema: {
        ...flow.inputSchema,
        properties: { ...flow.inputSchema.properties, request_key: requestKey },
        required: [...flow.inputSchema.required, "request_key"],
      },
      async execute(actor, args) {
        const id = identity(actor, args.request_key);
        if (!id) return { invalidInput: true };
        const { request_key: _key, ...input } = args;
        const fingerprint = digest([flow.signature, Object.entries(input).sort()]);
        const catalog = new Map(
          createRuntime(pack, actor).catalog.map((item) => [item.name, item]),
        );
        for (const step of flow.steps) {
          for (const command of [step, step.verify, step.compensate, step.compensate?.verify]) {
            if (!command) continue;
            const operation = catalog.get(command.action);
            if (!operation) return { hostError: "host_access_denied" };
            const mapped = resolveInput(command, input);
            if ("keyed" in command && command.keyed) mapped.request_key = id.key;
            if (!validStaticInput(command, mapped, operation.inputSchema))
              return { invalidInput: true };
          }
        }
        const [created] = await database.orm
          .insert(flowRuns)
          .values({
            ...id,
            signature: native.usesAtomic ? nativeSignature : flow.signature,
            fingerprint,
            state: { phase: "forward", index: 0, input, receipts: [] },
          })
          .onConflictDoNothing()
          .returning();
        const run = created ?? (await load(id));
        if (!run) return null;
        if (run.fingerprint !== fingerprint) return { recordConflict: true };
        return describe(run, flow);
      },
    },
    {
      name: advanceName,
      flowView: { name: flow.name, title: flow.title, role: "advance" },
      title: `继续${flow.title}`,
      description: "使用当前流程版本推进一步、核实未知结果，或执行已声明的补偿。",
      inputSchema: revisionInput,
      async execute(actor, args) {
        const id = identity(actor, args.request_key);
        if (!id) return { invalidInput: true };
        const run = await load(id);
        if (!run) return null;
        const { state } = run;
        if (state.phase !== "forward" && state.phase !== "compensating") return describe(run, flow);
        if (!sameFlowContract(run, flow)) return { recordConflict: true };
        if (args.revision !== run.revision) return describe(run, flow);
        const effect = currentEffect(state, flow);
        if (!effect) return describe(run, flow);
        const executionActor = effect.native ? actorForNativeFlowCreate(actor) : actor;
        const runtime = createRuntime(pack, executionActor);
        const receipt = currentReceipt(state);
        const command = runtime.catalog.find((item) => item.name === effect.action);
        if (
          !command ||
          !hasEffectGrants(flow, effect, new Set(runtime.catalog.map((item) => item.name)))
        )
          return { hostError: "host_access_denied" };
        if (isPending(receipt)) {
          const operation = operations.get(effect.action);
          const correlated = operation && isCorrelatedHostOperation(operation);
          const payload = bindStepInput(flow, state, effect);
          const fingerprint =
            operation && expectedHostAttemptFingerprint(operation, pack.version, payload);
          const attempt =
            receipt.hostRequestKey && fingerprint && !receipt.hostConfirmed
              ? correlated
                ? await reconcileHostAttempt(actor, receipt.action, receipt.hostRequestKey, payload)
                : await lookupHostAttempt(
                    actor,
                    receipt.action,
                    receipt.hostRequestKey,
                    fingerprint,
                  )
              : null;
          if (attempt?.receipt.status === "pending") return describe(run, flow);
          if (receipt.hostRequestKey && !receipt.hostConfirmed && !attempt) {
            if (!fingerprint || receipt.status !== "dispatching") return describe(run, flow);
            const recovered = await recoverUnclaimedHost(run, {
              state: readyForHostRetry(state, flow, receipt),
              signature: recoveredSignature(run),
            });
            const current = recovered ?? (await load(id));
            return current ? describe(current, flow) : null;
          }
          if (receipt.status === "dispatching" || (correlated && !receipt.hostConfirmed)) {
            const stored = attempt?.receipt;
            if (!stored?.finishedAt) return describe(run, flow);
            if (stored.status === "verified") {
              const verified = await satisfiesVerification(runtime, effect, state, flow);
              return resultAfter(
                run,
                finish(
                  state,
                  flow,
                  captureHostReceipt(flow, receipt, attempt?.report),
                  verified ? "applied" : "unknown",
                  verified ? undefined : "verification_pending",
                ),
              );
            }
            if (stored.error === "host_unavailable")
              return resultAfter(run, finish(state, flow, receipt, "not_dispatched", stored.error));
            if (stored.error === "host_rejected" || stored.error === "host_access_denied")
              return resultAfter(run, finish(state, flow, receipt, "rejected", stored.error));
            if (correlated) return describe(run, flow);
          }
          if (!effect.verify || !(await satisfiesVerification(runtime, effect, state, flow)))
            return describe(run, flow);
          return resultAfter(
            run,
            finish(
              state,
              flow,
              receipt,
              receipt.hostConfirmed || receipt.nativeCommitted || receipt.outputs
                ? "applied"
                : "reconciled",
            ),
          );
        }
        const direction = state.phase === "compensating" ? "compensating" : "forward";
        const input = bindStepInput(flow, state, effect);
        if (effect.keyed)
          input.request_key = digest([
            id.scope,
            id.namespace,
            id.flow,
            id.principal,
            id.key,
            state.index,
            direction,
            ...(state.takeover ? [id.invokedBy] : []),
            ...(receipt?.hostAttemptNumber === undefined ? [] : [receipt.hostAttemptNumber]),
          ]);
        const actionReceipt: FlowReceipt = {
          action: effect.action,
          index: state.index,
          direction,
          status: "dispatching",
          startedAt: new Date().toISOString(),
          ...(receipt?.hostAttemptNumber !== undefined && {
            hostAttemptNumber: receipt.hostAttemptNumber,
          }),
          ...(effect.hostWrite &&
            typeof input.request_key === "string" && { hostRequestKey: input.request_key }),
        };
        if (!validFields(input, command.inputSchema)) {
          return resultAfter(run, {
            ...storeReceipt(state, {
              ...actionReceipt,
              status: "not_dispatched",
              error: "output_binding_unavailable",
            }),
            phase: "needs_attention",
          });
        }
        const applyNative = await native.apply(effect.action, executionActor, input);
        if (applyNative) {
          const saved = await commitNative(run, nativeSignature, async (tx) =>
            nativeStepResult({
              flow,
              state,
              receipt: actionReceipt,
              outcome: await applyNative(tx),
              requiresVerification: !!effect.verify,
            }),
          ).catch((error: unknown) => {
            if (error instanceof NativePreparationStale) return { recordStale: true } as const;
            throw error;
          });
          if (saved && "recordStale" in saved) return saved;
          if (!saved) {
            const current = await load(id);
            return current ? describe(current, flow) : null;
          }
          const pending = currentReceipt(saved.state);
          if (
            pending?.status === "unknown" &&
            pending.nativeCommitted &&
            (await satisfiesVerification(runtime, effect, state, flow))
          ) {
            return resultAfter(saved, finish(saved.state, flow, pending, "applied"));
          }
          return describe(saved, flow);
        }
        const claimed = await replace(run, storeReceipt(state, actionReceipt));
        if (!claimed) {
          const current = await load(id);
          return current ? describe(current, flow) : null;
        }
        const outcome = await runtime.invoke(effect.action, input).catch(() => ({
          ok: false as const,
          error: "execution_interrupted",
        }));
        const result = resultStatus(effect, outcome);
        const status =
          result === "applied" && !(await satisfiesVerification(runtime, effect, state, flow))
            ? "unknown"
            : result;
        return resultAfter(
          claimed,
          finish(
            claimed.state,
            flow,
            result === "applied" && outcome.ok
              ? (effect.hostWrite ? captureHostReceipt : captureStepOutput)(
                  flow,
                  actionReceipt,
                  outcome.report,
                )
              : actionReceipt,
            status,
            outcome.ok
              ? status === "unknown"
                ? "verification_pending"
                : undefined
              : outcome.error,
          ),
        );
      },
    },
    {
      name: takeoverName,
      flowView: { name: flow.name, title: flow.title, role: "takeover" },
      title: `接管${flow.title}`,
      description: "收回你委托给 Agent 的流程。接管时核对原请求，再更新执行身份。",
      requiresHuman: true,
      inputSchema: revisionInput,
      async execute(actor, args) {
        const id = identity(actor, args.request_key);
        if (!id) return { invalidInput: true };
        if (!canInspectDelegatedRun(actor)) return { hostError: "host_access_denied" };
        const run = await load(id, true);
        if (!run) return null;
        if (args.revision !== run.revision) return { recordStale: true };
        const effect = currentEffect(run.state, flow);
        if (!effect || !canAttemptTakeover(actor, run, flow)) return { invalidTransition: true };
        const receipt = currentReceipt(run.state);
        const transferred = (state: FlowState): FlowState => ({
          ...state,
          takeover: {
            fromDelegation: run.invokedBy,
            acceptedAt: new Date().toISOString(),
            ...(receipt?.hostRequestKey && { previousHostRequestKey: receipt.hostRequestKey }),
          },
        });
        if (isHostDispatch(receipt)) {
          const resumed = await recoverUnclaimedHost(run, {
            state: transferred(readyForHostRetry(run.state, flow, receipt)),
            signature: recoveredSignature(run),
            nextOwner: id.invokedBy,
          });
          return resumed ? describe(resumed, flow) : { hostError: "host_outcome_unverified" };
        }
        const saved = await takeover(run, {
          nextOwner: id.invokedBy,
          expectedFingerprint: expectedHostFingerprint(effect, run.state),
          stateForTakeover(confirmed) {
            const state =
              confirmed && receipt
                ? finish(
                    run.state,
                    flow,
                    captureHostReceipt(flow, receipt, confirmed),
                    effect.verify ? "unknown" : "applied",
                  )
                : run.state;
            return transferred(state);
          },
        });
        if (!saved) return { recordStale: true };
        return "hostAttemptClaimed" in saved
          ? { hostError: "host_outcome_unverified" }
          : describe(saved, flow);
      },
    },
    read,
  ];
}
