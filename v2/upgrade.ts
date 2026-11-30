import { parseArgs } from "node:util";
import { z } from "zod";
import { installedHost } from "./connectors/installed";
import { upgradePack } from "./pack-upgrade";
import { createDatabase } from "./storage/database";
import { requireCurrentStorage } from "./storage/readiness";

const backfills = z
  .array(
    z.strictObject({
      entity: z.string().min(1),
      field: z.string().min(1),
      value: z.union([z.string(), z.number(), z.boolean()]),
    }),
  )
  .min(1);

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { from: { type: "string" } },
  });
  const [modulePath] = positionals;
  const expectedVersion = values.from;
  if (!modulePath || positionals.length !== 1 || !expectedVersion)
    throw new Error("Usage: bun v2/upgrade.ts <absolute pack path> --from <installed version>");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const declarations = backfills.parse(JSON.parse(await Bun.stdin.text()));
  const database = createDatabase(url);
  try {
    await requireCurrentStorage(database);
    const result = await upgradePack({
      database,
      modulePath,
      host: await installedHost(),
      expectedVersion,
      backfills: declarations,
    });
    console.log(JSON.stringify(result));
  } finally {
    await database.close();
  }
}

await main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : "Application upgrade failed");
  process.exitCode = 1;
});
