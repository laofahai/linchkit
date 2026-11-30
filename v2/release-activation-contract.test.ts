import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostedApplication } from "./hosted-application";
import type { PackDefinition } from "./installed";
import { recordPackContract } from "./pack-contract";
import { activateRelease, prepareRelease, releaseStatus } from "./releases/activation";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "standby admission preserves the active contract and activation rechecks its prepared model",
  async () => {
    if (!url) throw new Error("Dedicated test PostgreSQL required");
    const database = createDatabase(url);
    const directory = await mkdtemp(join(tmpdir(), "lk-release-contract-"));
    const namespace = `activation-contract-${crypto.randomUUID()}`;
    const origin = new URL("http://release.local");
    const applications: Awaited<ReturnType<typeof hostedApplication>>[] = [];
    try {
      await migrateDatabase(database);
      const base: PackDefinition = {
        name: "Contract fixture",
        namespace,
        version: "1",
        entities: [
          {
            name: "item",
            title: "Item",
            source: { kind: "native" },
            fields: { label: { type: "string", title: "Label", required: true } },
          },
        ],
      };
      const extended: PackDefinition = {
        ...base,
        entities: [
          {
            ...base.entities?.[0],
            name: "item",
            title: "Item",
            source: { kind: "native" },
            fields: {
              label: { type: "string", title: "Label", required: true },
              note: { type: "string", title: "Note" },
            },
          },
        ],
      };
      for (const [file, definition] of [
        ["base", base],
        ["extended", extended],
        ["version", { ...base, version: "2" }],
      ] as const)
        await Bun.write(
          join(directory, `${file}.ts`),
          `export function createPack(){return ${JSON.stringify(definition)}}`,
        );
      const application = async (file: string) => {
        const app = await hostedApplication({
          database,
          modulePath: join(directory, `${file}.ts`),
          watch: false,
          coordinateReleases: true,
          settings: () => ({ origin, revision: `artifact-${file}` }),
        });
        applications.push(app);
        return app;
      };
      const first = await application("base");
      const candidate = (await (await first.fetch(new Request(new URL("/readyz", origin)))).json())
        .candidate;
      await activateRelease(database, {
        namespace,
        generation: candidate.generation,
        expectedGeneration: null,
      });
      for (const file of ["extended", "version"])
        await expect(application(file)).rejects.toMatchObject({ code: "release_schema_changed" });
      const restarted = await application("base");
      expect((await restarted.fetch(new Request(new URL("/readyz", origin)))).status).toBe(200);
      expect((await releaseStatus(database, namespace)).candidates).toHaveLength(1);
      const prepared = (await releaseStatus(database, namespace)).active;
      if (!prepared) throw new Error("Missing prepared model");
      // An explicitly separate model admission invalidates the reviewed candidate.
      await recordPackContract(database, extended);
      await expect(
        prepareRelease(
          database,
          { ...candidate, generation: "b".repeat(64) },
          prepared.modelDigest,
        ),
      ).rejects.toMatchObject({ code: "release_schema_changed" });
      await expect(
        activateRelease(database, {
          namespace,
          generation: candidate.generation,
          expectedGeneration: candidate.generation,
        }),
      ).rejects.toMatchObject({ code: "release_schema_changed" });
    } finally {
      await Promise.all(applications.map((app) => app.close()));
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
