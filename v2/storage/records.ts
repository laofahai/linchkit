import { and, desc, eq, sql } from "drizzle-orm";
import { bindNativeRecordOutbox } from "../events/outbox";
import type { NativeEventBinding, NativeRecordEventKind } from "../events/types";
import type { NativeRecordAccess } from "../record-policy";
import { nativeStateSql } from "../record-state";
import type { Database } from "./database";
import { lockNativeWriter } from "./pack-contract";
import { nativeRecords } from "./schema";

export type StoredRecord = typeof nativeRecords.$inferSelect;
type RecordKey = Pick<StoredRecord, "scope" | "model" | "id">;
type ScopedRecordKey = RecordKey & { access?: NativeRecordAccess };
type RecordOrm = Pick<Database["orm"], "select" | "insert" | "update">;
type RecordTransaction = Parameters<Parameters<Database["orm"]["transaction"]>[0]>[0];
type RecordStore = ReturnType<typeof bindRecordStore> & {
  withTransaction(tx: RecordTransaction): TransactionalRecordStore;
};
type TransactionalRecordStore = RecordStore & { ensureWriter(): Promise<void> };
type CreateInput = RecordKey &
  Pick<StoredRecord, "values"> & {
    initialState?: { field: string; value: string };
  };
type TransitionInput = ScopedRecordKey & {
  trackRevision?: boolean;
  expectedRevision?: number;
  field: string;
  initial: string;
  from: string;
  to: string;
};

export function matchesCreationValues(
  original: StoredRecord["values"],
  values: StoredRecord["values"],
) {
  const entries = Object.entries(values);
  return (
    entries.length ===
      Object.keys(original).filter((field) => field !== "_baseline_unknown").length &&
    entries.every(([name, value]) => Object.hasOwn(original, name) && original[name] === value)
  );
}

function byKey({ scope, model, id }: RecordKey) {
  return and(
    eq(nativeRecords.scope, scope),
    eq(nativeRecords.model, model),
    eq(nativeRecords.id, id),
  );
}

function byAccess(access: NativeRecordAccess | undefined, values = sql`${nativeRecords.values}`) {
  if (!access) return undefined;
  return sql`(${values}) -> ${access.field}::text IN (
    SELECT jsonb_array_elements(${JSON.stringify(access.values)}::jsonb)
  )`;
}

export function createRecordStore(
  database: { orm: RecordOrm & Partial<Pick<Database["orm"], "transaction">> },
  events?: NativeEventBinding & { writerVersion?: string },
): RecordStore {
  const appendEvent = events && bindNativeRecordOutbox(events);
  const writer = events?.writerVersion && {
    namespace: events.namespace,
    version: events.writerVersion,
  };
  function bind(orm: RecordOrm, tx?: RecordTransaction): TransactionalRecordStore {
    const records = bindRecordStore(orm);
    let writerCheck: Promise<void> | undefined;
    async function ensureWriter() {
      if (writer && tx) writerCheck ??= lockNativeWriter(tx, writer);
      await writerCheck;
    }
    async function mutate<T>(apply: (store: ReturnType<typeof bindRecordStore>) => Promise<T>) {
      if (!appendEvent) return apply(records);
      const withinTransaction = async (transaction: RecordTransaction) => {
        if (tx) await ensureWriter();
        else if (writer) await lockNativeWriter(transaction, writer);
        return apply(
          bindRecordStore(transaction, (record, kind) => appendEvent(transaction, record, kind)),
        );
      };
      if (tx) return withinTransaction(tx);
      if (!database.orm.transaction)
        throw new Error("Native record events require a shared transaction");
      return database.orm.transaction(withinTransaction, { isolationLevel: "read committed" });
    }
    return {
      ...records,
      create: (input) => mutate((store) => store.create(input)),
      edit: (input) => mutate((store) => store.edit(input)),
      transition: (input) => mutate((store) => store.transition(input)),
      withTransaction: (tx) => bind(tx, tx),
      ensureWriter,
    };
  }
  return bind(database.orm);
}

function bindRecordStore(
  orm: RecordOrm,
  appendEvent?: (key: RecordKey, kind: NativeRecordEventKind) => Promise<void>,
) {
  async function read(key: ScopedRecordKey): Promise<StoredRecord | null> {
    const [row] = await orm
      .select()
      .from(nativeRecords)
      .where(and(byKey(key), byAccess(key.access)))
      .limit(1);
    return row ?? null;
  }

  async function list({
    scope,
    model,
    cursor,
    state,
    access,
  }: {
    scope: string;
    model: string;
    cursor: string | null;
    state?: { field: string; value: string; initial: string };
    access?: NativeRecordAccess;
  }) {
    const limit = 25;
    const boundary = cursor
      ? sql`(${nativeRecords.createdAt}, ${nativeRecords.id}) < (
      SELECT previous.created_at, previous.id FROM ${nativeRecords} AS previous
      WHERE previous.scope = ${scope} AND previous.model = ${model} AND previous.id = ${cursor}
      ${access ? sql`AND ${byAccess(access, sql`previous."values"`)}` : undefined}
    )`
      : undefined;
    const rows = await orm
      .select({ id: nativeRecords.id })
      .from(nativeRecords)
      .where(
        and(
          eq(nativeRecords.scope, scope),
          eq(nativeRecords.model, model),
          boundary,
          byAccess(access),
          state
            ? sql`${nativeStateSql(sql`${nativeRecords.values}`, state)} = to_jsonb(${state.value}::text)`
            : undefined,
        ),
      )
      .orderBy(desc(nativeRecords.createdAt), desc(nativeRecords.id))
      .limit(limit + 1);
    const ids = rows.slice(0, limit).map((row) => row.id);
    return { ids, nextCursor: rows.length > limit ? (ids[ids.length - 1] ?? null) : null };
  }

  // Legacy rows can be retried using the earliest saved values, but their original
  // creation values were never recorded and cannot support a historical comparison.
  const retryBaseline = sql`coalesce(${nativeRecords.creationValues},
    ${nativeRecords.values} || '{"_baseline_unknown":true}'::jsonb)`;

  async function create({
    values,
    initialState,
    ...key
  }: CreateInput): Promise<StoredRecord | { conflict: true }> {
    const [created] = await orm
      .insert(nativeRecords)
      .values({
        ...key,
        creationValues: values,
        stateEnteredAt: initialState ? sql`clock_timestamp()` : null,
        stateEpisode: initialState ? crypto.randomUUID() : null,
        values: initialState ? { ...values, [initialState.field]: initialState.value } : values,
      })
      .onConflictDoNothing()
      .returning();
    if (created) {
      await appendEvent?.(key, "created");
      return created;
    }
    const existing = await read(key);
    if (!existing) throw new Error("Previously created native record is missing");
    const original = existing.creationValues ?? existing.values;
    return matchesCreationValues(original, values) ? existing : { conflict: true };
  }

  const storedRevision = sql`coalesce((${nativeRecords.values} ->> '_edit_revision')::bigint, 0)`;
  const advanceRevision = sql`jsonb_build_object('_edit_revision', ${storedRevision} + 1)`;

  async function edit(
    input: ScopedRecordKey & {
      revision: number;
      patch: StoredRecord["values"];
      state: { field: string; initial: string; expected: string };
    },
  ) {
    const { revision, patch, state } = input;
    const nextValues = sql`${nativeRecords.values} || ${JSON.stringify(patch)}::jsonb || ${advanceRevision}`;
    const [updated] = await orm
      .update(nativeRecords)
      .set({
        creationValues: retryBaseline,
        values: nextValues,
      })
      .where(
        and(
          byKey(input),
          byAccess(input.access),
          byAccess(input.access, nextValues),
          sql`${storedRevision} = ${revision}`,
          sql`${nativeStateSql(sql`${nativeRecords.values}`, state)} = to_jsonb(${state.expected}::text)`,
        ),
      )
      .returning();
    if (!updated) return null;
    await appendEvent?.(input, "edited");
    return updated;
  }

  async function transition({
    trackRevision,
    expectedRevision,
    field,
    initial,
    from,
    to,
    access,
    ...key
  }: TransitionInput): Promise<StoredRecord | null | { conflict: true } | { recordStale: true }> {
    const state = nativeStateSql(sql`${nativeRecords.values}`, { field, initial });
    const nextValues = sql`jsonb_set(${nativeRecords.values}, array[${field}::text], to_jsonb(${to}::text)) || ${trackRevision ? advanceRevision : sql`'{}'::jsonb`}`;
    const [updated] = await orm
      .update(nativeRecords)
      .set({
        stateEnteredAt: sql`clock_timestamp()`,
        stateEpisode: crypto.randomUUID(),
        creationValues: retryBaseline,
        values: nextValues,
      })
      .where(
        and(
          byKey(key),
          byAccess(access),
          byAccess(access, nextValues),
          sql`${state} = to_jsonb(${from}::text)`,
          expectedRevision === undefined ? undefined : sql`${storedRevision} = ${expectedRevision}`,
        ),
      )
      .returning();
    if (updated) {
      await appendEvent?.(key, "transitioned");
      return updated;
    }
    const current = await read({ ...key, access });
    if (!current) return null;
    if (expectedRevision !== undefined && (current.values._edit_revision ?? 0) !== expectedRevision)
      return { recordStale: true };
    return { conflict: true };
  }

  return { create, edit, list, read, transition };
}
