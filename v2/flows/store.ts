import { and, eq } from "drizzle-orm";
import {
  closeHostAttemptForTakeover,
  closeUnclaimedHostAttempt,
} from "../connectors/host-attempts";
import type { Report } from "../core";
import type { Database } from "../storage/database";
import { flowRuns } from "../storage/schema";
import { currentReceipt, isHostDispatch } from "./results";
import { type FlowState, hostDispatchInterrupted } from "./types";

export type FlowRun = typeof flowRuns.$inferSelect;
export type FlowTransaction = Parameters<Parameters<Database["orm"]["transaction"]>[0]>[0];
export type FlowRunIdentity = Pick<
  FlowRun,
  "scope" | "namespace" | "flow" | "principal" | "key" | "invokedBy"
>;

function byRun(key: FlowRunIdentity, includeOtherDelegations = false) {
  return and(
    eq(flowRuns.scope, key.scope),
    eq(flowRuns.namespace, key.namespace),
    eq(flowRuns.flow, key.flow),
    eq(flowRuns.principal, key.principal),
    eq(flowRuns.key, key.key),
    includeOtherDelegations ? undefined : eq(flowRuns.invokedBy, key.invokedBy),
  );
}

function currentRevision(run: FlowRun) {
  return and(byRun(run), eq(flowRuns.revision, run.revision));
}

function hostAttemptOf(run: FlowRun, operation: string, key: string) {
  const { scope, namespace, principal, invokedBy } = run;
  return { scope, namespace, principal, invokedBy, operation, key };
}

export function createFlowStore(database: Database) {
  return {
    async load(id: FlowRunIdentity, includeOtherDelegations = false) {
      const [row] = await database.orm
        .select()
        .from(flowRuns)
        .where(byRun(id, includeOtherDelegations))
        .limit(1);
      return row;
    },
    async replace(run: FlowRun, state: FlowState) {
      const [saved] = await database.orm
        .update(flowRuns)
        .set({ state, revision: run.revision + 1 })
        .where(currentRevision(run))
        .returning();
      return saved;
    },
    async commitNative(
      run: FlowRun,
      signature: string,
      apply: (tx: FlowTransaction) => Promise<FlowState>,
    ) {
      return database.orm.transaction(
        async (tx) => {
          const current = currentRevision(run);
          const [locked] = await tx
            .select({ key: flowRuns.key })
            .from(flowRuns)
            .where(current)
            .for("update");
          if (!locked) return;
          const state = await apply(tx);
          const [saved] = await tx
            .update(flowRuns)
            .set({ state, signature, revision: run.revision + 2 })
            .where(current)
            .returning();
          if (!saved) throw new Error("The locked flow run did not accept the native receipt");
          return saved;
        },
        { isolationLevel: "read committed" },
      );
    },
    async recoverUnclaimedHost(
      run: FlowRun,
      options: { state: FlowState; signature: string; nextOwner?: string },
    ) {
      const receipt = currentReceipt(run.state);
      if (!isHostDispatch(receipt)) return;
      const attempt = hostAttemptOf(run, receipt.action, receipt.hostRequestKey);
      return database.orm.transaction(async (tx) => {
        const current = currentRevision(run);
        const [locked] = await tx
          .select({ key: flowRuns.key })
          .from(flowRuns)
          .where(current)
          .for("update");
        if (!locked || !(await closeUnclaimedHostAttempt(tx, attempt))) return;
        const [updated] = await tx
          .update(flowRuns)
          .set({
            state: options.state,
            signature: options.signature,
            invokedBy: options.nextOwner ?? run.invokedBy,
            revision: run.revision + 1,
          })
          .where(current)
          .returning();
        if (!updated) throw new Error("The locked flow run did not accept recovery");
        return updated;
      });
    },
    async takeover(
      run: FlowRun,
      options: {
        nextOwner: string;
        expectedFingerprint?: string;
        stateForTakeover: (report?: Report) => FlowState;
      },
    ) {
      return database.orm.transaction(async (tx) => {
        const current = currentRevision(run);
        const [locked] = await tx
          .select({ key: flowRuns.key })
          .from(flowRuns)
          .where(current)
          .for("update");
        if (!locked) return;
        const receipt = currentReceipt(run.state);
        let confirmed: Report | undefined;
        if (
          receipt?.status === "not_dispatched" &&
          receipt.hostRequestKey &&
          receipt.error !== hostDispatchInterrupted
        ) {
          const attempt = await closeHostAttemptForTakeover(
            tx,
            hostAttemptOf(run, receipt.action, receipt.hostRequestKey),
            options.expectedFingerprint,
          );
          if (!attempt.allowed) return { hostAttemptClaimed: true } as const;
          confirmed = attempt.report;
        }
        const [saved] = await tx
          .update(flowRuns)
          .set({
            state: options.stateForTakeover(confirmed),
            invokedBy: options.nextOwner,
            revision: run.revision + 1,
          })
          .where(current)
          .returning();
        if (!saved) throw new Error("The locked flow run did not accept takeover");
        return saved;
      });
    },
  };
}
