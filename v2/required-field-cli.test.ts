import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webHandler } from "./adapters/http";
import { createRuntime } from "./core";
import { hostedApplication } from "./hosted-application";
import { installPackFactory, type PackDefinition } from "./installed";
import { recordPackContract } from "./pack-contract";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "an explicit upgrade backfills fields and fences a live old replica and stale cold starts",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const replica = createDatabase(url);
    const directory = await mkdtemp(join(tmpdir(), "lk-upgrade-cli-"));
    const scope = crypto.randomUUID();
    const namespace = `upgrade_${crypto.randomUUID().slice(0, 8)}`;
    const actor = { scope, grants: ["create_item", "read_item"] };
    let deployment: Awaited<ReturnType<typeof hostedApplication>> | undefined;
    async function definition(version: string, required: boolean) {
      const path = join(directory, `pack-${version}.ts`);
      const pack: PackDefinition = {
        name: "Inventory",
        namespace,
        version,
        entities: [
          {
            name: "item",
            title: "Item",
            source: { kind: "native" },
            fields: {
              name: { type: "string", title: "Name", required: true },
              location: { type: "integer", title: "Location", required, minimum: 1 },
            },
          },
        ],
      };
      await Bun.write(path, `export function createPack() { return ${JSON.stringify(pack)}; }`);
      return installPackFactory(database, () => pack);
    }

    try {
      await migrateDatabase(database);
      const before = await definition("1", false);
      await recordPackContract(database, before.definition);
      const oldReplica = await installPackFactory(replica, () => before.definition);
      const oldEndpoint = webHandler(createRuntime(oldReplica.pack, actor));
      deployment = await hostedApplication({
        database: replica,
        modulePath: join(directory, "pack-1.ts"),
        watch: false,
        settings: () => ({ origin: new URL("http://localhost"), revision: "old-build" }),
      });
      const readiness = new URL("/readyz", "http://localhost");
      expect((await deployment.fetch(new Request(readiness))).status).toBe(200);
      const initial = await createRuntime(before.pack, actor).invoke("create_item", {
        name: "Legacy",
      });
      if (!initial.ok) throw new Error("Expected an old native record");
      const after = await definition("2", true);
      await expect(recordPackContract(database, after.definition)).rejects.toThrow(
        /requires a migration/,
      );

      async function release(value: number) {
        const command = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            new URL("./upgrade.ts", import.meta.url).pathname,
            join(directory, "pack-2.ts"),
            "--from",
            "1",
          ],
          {
            env: { DATABASE_URL: url },
            stdin: new Blob([JSON.stringify([{ entity: "item", field: "location", value }])]),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [code, stdout, stderr] = await Promise.all([
          command.exited,
          new Response(command.stdout).text(),
          new Response(command.stderr).text(),
        ]);
        return { code, stdout, stderr };
      }
      const invalid = await release(0);
      expect(invalid.code).toBe(1);
      const unchanged = await createRuntime(before.pack, actor).invoke("read_item", {
        id: initial.report.record,
      });
      expect(unchanged).toMatchObject({ ok: true, report: { output: { name: "Legacy" } } });
      if (!unchanged.ok) throw new Error("Old model must remain usable");
      expect(unchanged.report.output).not.toHaveProperty("location");
      const applied = await release(4);
      if (applied.code !== 0) throw new Error(applied.stderr);
      expect(JSON.parse(applied.stdout)).toMatchObject({
        status: "applied",
        version: "2",
        updatedRecords: 1,
      });
      expect(JSON.parse((await release(4)).stdout)).toMatchObject({
        status: "already_applied",
        updatedRecords: 0,
      });
      const stale = await oldEndpoint(
        new Request("http://localhost/api/actions/create_item", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Stale replica" }),
        }),
      );
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ ok: false, error: "model_changed" });
      expect((await deployment.fetch(new Request(readiness))).status).toBe(503);
      await recordPackContract(database, after.definition);
      await expect(recordPackContract(database, before.definition)).rejects.toThrow(
        /requires a migration/,
      );
      expect(
        await createRuntime(after.pack, actor).invoke("read_item", { id: initial.report.record }),
      ).toMatchObject({ ok: true, report: { output: { name: "Legacy", location: 4 } } });
    } finally {
      await deployment?.close();
      await Promise.all([database.close(), replica.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
