import { and, eq } from "drizzle-orm";
import type { Database } from "../storage/database";
import type { BuildSource } from "./github";
import { gitRevision } from "./github";
import { releaseReceipts } from "./schema";

export function createReleaseVerifier(options: {
  database: Database;
  buildSource: BuildSource;
  version: string;
  revision: string;
}) {
  const { revision, database, version } = options;
  return {
    async verify({ actor, run, scope }: { actor: string; run: string; scope: string }) {
      if (!gitRevision.test(revision)) return null;
      const build = await options.buildSource.successfulRun(run);
      if (!build || build.run !== run || build.revision !== revision) return null;
      const [created] = await database.orm
        .insert(releaseReceipts)
        .values({
          scope,
          revision,
          actor,
          version,
          buildRun: build.run,
          buildUrl: build.url,
        })
        .onConflictDoNothing()
        .returning();
      if (created) return created;
      const [receipt] = await database.orm
        .select()
        .from(releaseReceipts)
        .where(
          and(
            eq(releaseReceipts.scope, scope),
            eq(releaseReceipts.revision, revision),
            eq(releaseReceipts.version, version),
          ),
        );
      return receipt ?? null;
    },
  };
}
