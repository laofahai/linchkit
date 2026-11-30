import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDatabase, type Database } from "./database";
import { migrationsFolder, requireCurrentStorage, storageState } from "./readiness";

export async function migrateDatabase(database: Database) {
  await database.withMigrationLock(async () => {
    if ((await storageState(database)) === "mismatch")
      throw new Error(
        "Stored migration history differs from the bundled SQL. Check the deployment revision before migrating.",
      );
    await migrate(database.orm, {
      migrationsFolder,
      migrationsSchema: "linchkit_migrations",
    });
    await requireCurrentStorage(database);
  });
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const database = createDatabase(url);
  try {
    await migrateDatabase(database);
    console.log("LinchKit database migrations are current");
  } finally {
    await database.close();
  }
}
