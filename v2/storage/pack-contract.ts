import { sql } from "drizzle-orm";
import { NativeWriterFenced } from "../model-precondition";
import type { Database } from "./database";

// Business model keys are JSON arrays, so a pack cannot claim this reserved row.
export const packContractModel = "linchkit:pack-contract:v1";
export const packContractScope = "linchkit";

export function packContractLockKey(namespace: string) {
  return JSON.stringify([packContractModel, namespace]);
}

type ContractReader = Pick<Database["orm"], "execute">;
type Writer = { namespace: string; version: string };

export async function isCurrentNativeWriter(orm: ContractReader, { namespace, version }: Writer) {
  const [active] = await orm.execute<{ version: string }>(sql`
    select (values->>'manifest')::jsonb->>'version' as version from linchkit_native_records
      where scope=${packContractScope} and model=${packContractModel} and id=${namespace}
        and values ? 'required_field_upgrade'`);
  return !active || active.version === version;
}

export async function lockNativeWriter(tx: ContractReader, writer: Writer) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${packContractLockKey(writer.namespace)}, 0))`,
  );
  // The separate SELECT sees the admitted version even if this transaction waited for cutover.
  if (!(await isCurrentNativeWriter(tx, writer))) throw new NativeWriterFenced();
}
