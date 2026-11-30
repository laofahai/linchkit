import { expect, test } from "bun:test";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrationState, migrationsFolder } from "./readiness";

test("readiness distinguishes pending migrations, skipped history and changed SQL", () => {
  const history = readMigrationFiles({ migrationsFolder }).map(({ folderMillis, hash }) => ({
    created_at: String(folderMillis),
    hash,
  }));
  expect(migrationState([])).toBe("pending");
  expect(migrationState(history.slice(0, -1))).toBe("pending");
  expect(migrationState(history.slice(1))).toBe("mismatch");
  expect(migrationState(history.map((row) => ({ ...row, hash: "changed" })))).toBe("mismatch");
  expect(migrationState([...history, { created_at: "9999999999999", hash: "future" }])).toBe(
    "mismatch",
  );
  expect(migrationState([...history, ...history])).toBe("mismatch");
  expect(migrationState(history)).toBe("current");
});
