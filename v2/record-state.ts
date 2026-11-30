import { type SQL, sql } from "drizzle-orm";

interface NativeState {
  field: string;
  initial: string;
}

// Only an absent workflow field means the initial state. Explicit values,
// including JSON null, keep their stored meaning in both memory and SQL.
export function nativeStateValue(values: Readonly<Record<string, unknown>>, state: NativeState) {
  return Object.hasOwn(values, state.field) ? values[state.field] : state.initial;
}

export function nativeStateSql(values: SQL, state: NativeState): SQL {
  return sql`coalesce(${values} -> ${state.field}::text, to_jsonb(${state.initial}::text))`;
}
