import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export function createDatabase(url: string) {
  const client = postgres(url, {
    connect_timeout: 5,
    idle_timeout: 30,
    onnotice: () => {},
  });
  const orm = drizzle(client);

  return {
    client,
    orm,
    async health() {
      await orm.execute(sql`select 1`);
    },
    async close() {
      await client.end({ timeout: 5 });
    },
    async withMigrationLock<T>(task: () => Promise<T>): Promise<T> {
      const lock = postgres(url, {
        max: 1,
        connect_timeout: 5,
        idle_timeout: 0,
        max_lifetime: null,
      });
      try {
        await lock`select pg_advisory_lock(hashtextextended('linchkit-v2-migrations', 0))`;
        return await task();
      } finally {
        await lock.end({ timeout: 5 });
      }
    },
  };
}

export type Database = ReturnType<typeof createDatabase>;
