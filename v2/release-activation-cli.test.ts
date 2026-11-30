import { expect, test } from "bun:test";
import { persistedPackDefinition, recordPackContract } from "./pack-contract";
import { prepareRelease, releaseModelDigest } from "./releases/activation";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "operator CLI inspects candidates and requires an explicit activation expectation",
  async () => {
    if (!url) throw new Error("Dedicated test PostgreSQL required");
    const database = createDatabase(url);
    const namespace = `activation-cli-${crypto.randomUUID()}`;
    async function command(...args: string[]) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          new URL("./activate.ts", import.meta.url).pathname,
          ...args,
        ],
        {
          env: { DATABASE_URL: url },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stdout + stderr).not.toContain(url);
      return { code, stdout, stderr };
    }
    try {
      const help = await command("--help");
      expect(help.code).toBe(0);
      expect(JSON.parse(help.stdout)).toMatchObject({
        commands: expect.any(Array),
        configuration: { DATABASE_URL: expect.any(String) },
      });
      await migrateDatabase(database);
      const definition = { name: "CLI fixture", namespace, version: "1" };
      await recordPackContract(database, definition);
      const candidate = {
        namespace,
        version: "1",
        revision: "artifact-a",
        generation: "a".repeat(64),
      };
      await prepareRelease(
        database,
        candidate,
        releaseModelDigest(JSON.stringify(persistedPackDefinition(definition))),
      );
      const status = await command("status", namespace);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ active: null, candidates: [candidate] });
      expect((await command("activate", namespace, candidate.generation)).code).toBe(1);
      const activated = await command(
        "activate",
        namespace,
        candidate.generation,
        "--from",
        "none",
      );
      expect(activated.code).toBe(0);
      expect(JSON.parse(activated.stdout)).toMatchObject({
        ok: true,
        status: "activated",
        active: candidate,
      });
      const repeated = await command("activate", namespace, candidate.generation, "--from", "none");
      expect(JSON.parse(repeated.stdout).status).toBe("already_active");
      expect((await command("status", namespace, "unexpected")).code).toBe(1);
      const unknown = await command(
        "activate",
        namespace,
        "missing",
        "--from",
        candidate.generation,
      );
      expect(unknown.code).toBe(1);
      expect(JSON.parse(unknown.stderr)).toMatchObject({
        ok: false,
        error: "release_candidate_unknown",
      });
      expect(JSON.parse((await command("status", namespace)).stdout).active).toMatchObject(
        candidate,
      );
    } finally {
      await database.close();
    }
  },
  15_000,
);
