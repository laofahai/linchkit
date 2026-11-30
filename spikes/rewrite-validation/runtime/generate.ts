import { writeFileSync } from "node:fs";

const versions = ["base", "expand", "enforce"];
for (const [i, name] of versions.entries()) {
  writeFileSync(
    "schema.ts",
    `
import {pgTable, integer, text} from 'drizzle-orm/pg-core';
export const items=pgTable('items',{id:integer('id').primaryKey(), label:text('label').notNull(), legacy:text('legacy').notNull(), ${i ? "cents:integer('cents')" + (i === 2 ? ".notNull()" : "") + "," : ""}});
export const approvals=pgTable('approvals',{id:integer('id').primaryKey(),model:integer('model').notNull(),target:integer('target').notNull(),value:text('value').notNull(),status:text('status').notNull()});
`,
  );
  const r = Bun.spawnSync([
    "bun",
    "node_modules/drizzle-kit/bin.cjs",
    "generate",
    "--dialect=postgresql",
    "--schema=./schema.ts",
    "--out=./migrations",
    "--name=" + name,
  ]);
  if (r.exitCode !== 0) throw Error(r.stderr.toString());
}
