import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Database } from "./database";

export const migrationsFolder = fileURLToPath(new URL("./migrations/", import.meta.url));
const required = readMigrationFiles({ migrationsFolder });

export function migrationState(rows: readonly { created_at: string; hash: string }[]) {
  const applied = [...rows].sort((a, b) => Number(a.created_at) - Number(b.created_at));
  for (const [index, row] of applied.entries()) {
    const migration = required[index];
    if (migration?.folderMillis !== Number(row.created_at) || migration.hash !== row.hash)
      return "mismatch";
  }
  return applied.length === required.length ? "current" : "pending";
}

export async function storageState(database: Database) {
  try {
    return migrationState(
      await database.client<
        { created_at: string; hash: string }[]
      >`select created_at, hash from linchkit_migrations.__drizzle_migrations`,
    );
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") return "pending";
    throw error;
  }
}

export async function requireCurrentStorage(database: Database) {
  const state = await storageState(database);
  if (state !== "current")
    throw new Error(`Database migration state: ${state}. Check the v2 migrations before starting.`);
}
