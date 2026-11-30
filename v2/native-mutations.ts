import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { type Actor, type Operation, type RelationResult, validFields } from "./core";
import type { FlowTransaction } from "./flows/store";
import { nativeCreationTarget } from "./native-create";
import {
  type NativeRecordPolicy,
  nativeOwnerField,
  nativeRowAccess,
  nativeRowAllowed,
} from "./record-policy";
import { type RecordRule, recordRulesAllow } from "./record-rules";
import type { BoundRelation } from "./relations";
import type { createRecordStore, StoredRecord } from "./storage/records";
import { nativeRecords } from "./storage/schema";

type Records = ReturnType<typeof createRecordStore>;
type Write = Extract<Operation, { execute: unknown }>;
type ActionResult = ReturnType<Write["execute"]>;
type ApplyMutation = (
  records: Records,
  lockSnapshot?: (snapshot: StoredRecord) => Promise<void>,
) => ActionResult;
type PrepareMutation = (
  ...args: [...Parameters<Write["execute"]>, Records]
) => Promise<ApplyMutation>;
type AtomicMutation = {
  linked: boolean;
  prepare: (...args: Parameters<Write["execute"]>) => Promise<(tx: FlowTransaction) => Write>;
};

const atomicMutations = new WeakMap<Operation, AtomicMutation>();

export class NativePreparationStale extends Error {}

async function lockSnapshot(tx: FlowTransaction, snapshot: StoredRecord) {
  const [current] = await tx
    .select()
    .from(nativeRecords)
    .where(
      and(
        eq(nativeRecords.scope, snapshot.scope),
        eq(nativeRecords.model, snapshot.model),
        eq(nativeRecords.id, snapshot.id),
      ),
    )
    .for("update");
  if (!isDeepStrictEqual(current, snapshot))
    throw new NativePreparationStale("Native record changed during preparation");
}

export function withoutMutation(
  result: Awaited<ActionResult>,
  snapshot?: StoredRecord,
): ApplyMutation {
  return async (_store, verifySnapshot) => {
    if (snapshot) await verifySnapshot?.(snapshot);
    return result;
  };
}

export function nativeMutation(
  operation: Omit<Write, "execute">,
  records: Records,
  prepare: PrepareMutation,
  usesHostRelations: boolean,
): Write {
  const prepareAuthorized: PrepareMutation = async (actor, input, store) => {
    if (operation.projectForActor) {
      const schemas = operation.projectForActor(actor);
      if (!schemas || !validFields(input, schemas.inputSchema))
        return withoutMutation({ invalidInput: true });
    }
    return prepare(actor, input, store);
  };
  const bound: Write = {
    ...operation,
    async execute(actor, input) {
      return (await prepareAuthorized(actor, input, records))(records);
    },
  };
  atomicMutations.set(bound, {
    linked: usesHostRelations,
    async prepare(actor, input) {
      const prepared = usesHostRelations
        ? await prepareAuthorized(actor, input, records)
        : undefined;
      return (tx) => ({
        ...operation,
        async execute() {
          const txRecords = records.withTransaction(tx);
          await txRecords.ensureWriter();
          const apply = prepared ?? (await prepareAuthorized(actor, input, txRecords));
          return apply(txRecords, prepared ? (snapshot) => lockSnapshot(tx, snapshot) : undefined);
        },
      });
    },
  });
  return bound;
}

export function nativeMutationBinding(operation: Operation) {
  return atomicMutations.get(operation);
}

export function prepareNativeCreate(options: {
  model: string;
  reader: string;
  initialState?: { field: string; value: string };
  policy?: NativeRecordPolicy;
  rules?: readonly RecordRule[];
  relations: readonly BoundRelation[];
  resolveLinks: (actor: Actor, values: StoredRecord["values"]) => Promise<RelationResult[]>;
  project: (
    actor: Actor,
    id: string,
    values: StoredRecord["values"],
    links?: RelationResult[],
  ) => ActionResult;
}): PrepareMutation {
  const { model, reader, initialState, relations, resolveLinks, project, policy, rules } = options;
  return async (actor, input, records) => {
    const { request_key, ...submitted } = input;
    const values =
      policy?.row.kind === "owner" && actor.principalId
        ? { ...submitted, [nativeOwnerField]: actor.principalId }
        : submitted;
    const access = nativeRowAccess(policy, actor);
    if (!nativeRowAllowed(access, values)) return withoutMutation(null);
    const target = await nativeCreationTarget({
      actor,
      model,
      reader,
      records: access ? { read: (key) => records.read({ ...key, access }) } : records,
      requestKey: request_key,
      values,
      async canReadSubmittedRelations() {
        return (await resolveLinks(actor, values)).every(
          ({ status }) => status === "available" || status === "unset",
        );
      },
    });
    if ("conflict" in target) return withoutMutation({ recordConflict: true });
    if ("existing" in target) {
      const row = target.existing;
      const report = await project(actor, row.id, row.values);
      return async (_store, verifySnapshot) => {
        await verifySnapshot?.(row);
        return report;
      };
    }
    if (rules && !recordRulesAllow(rules, values)) return withoutMutation({ invalidInput: true });
    const links = await resolveLinks(actor, values);
    if (links.some(({ status }) => status === "unreachable"))
      return withoutMutation({ hostError: "host_unavailable" });
    if (links.some(({ status }) => status === "unavailable")) return withoutMutation(null);

    return async (store, verifySnapshot) => {
      const key = { scope: actor.scope, model, id: target.id };
      const row = await store.create({
        ...key,
        values,
        initialState,
      });
      if ("conflict" in row)
        return !access || (await store.read({ ...key, access })) ? { recordConflict: true } : null;
      if (!nativeRowAllowed(access, row.values)) return null;
      if (verifySnapshot) {
        if (relations.some(({ field }) => values[field] !== row.values[field])) {
          throw new NativePreparationStale("A concurrent create has different relation values");
        }
        await verifySnapshot(row);
      }
      return project(actor, row.id, row.values, verifySnapshot ? links : undefined);
    };
  };
}
