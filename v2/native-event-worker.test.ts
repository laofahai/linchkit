import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { loadPackModule } from "./installed";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "the production worker consumes committed module deliveries after a restart",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const directory = await mkdtemp(join(tmpdir(), "lk-events-worker-"));
    const entry = join(directory, "pack.ts");
    const namespace = `event_fixture_${crypto.randomUUID().slice(0, 8)}`;
    let worker: ReturnType<typeof Bun.spawn> | undefined;
    async function stopWorker() {
      if (worker?.exitCode === null) worker.kill();
      if (worker) expect(await worker.exited).toBe(0);
    }
    function startWorker() {
      worker = Bun.spawn(
        [process.execPath, "--no-env-file", new URL("./worker.ts", import.meta.url).pathname],
        {
          env: { DATABASE_URL: url, LINCHKIT_EVENT_PACK_MODULE: entry },
          stdout: "ignore",
          stderr: "inherit",
        },
      );
    }
    async function waitForReceipt(id: string) {
      const path = join(directory, `${id}.json`);
      for (let attempt = 0; attempt < 100 && worker?.exitCode === null; attempt++) {
        const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (content) return JSON.parse(content);
        await Bun.sleep(50);
      }
      throw new Error("Worker did not deliver the committed record event");
    }

    try {
      await migrateDatabase(database);
      await Bun.write(
        entry,
        `
      import { rename } from 'node:fs/promises';
      import { composePack } from ${JSON.stringify(new URL("./sdk.ts", import.meta.url).href)};
      export function createPack() {
        return composePack({ name: 'Stock', namespace: ${JSON.stringify(namespace)}, version: '1.0.0',
          entities: [{ name: 'asset', title: 'Asset', source: { kind: 'native' },
            fields: { name: { type: 'string', title: 'Name', required: true } } }] },
          [{ id: 'inventory', version: '1.0.0', subscribers: [{ id: 'committed_asset', entity: 'asset', version: '1',
            async handle(event) {
              const path = new URL('./' + event.recordId + '.json', import.meta.url);
              const pending = new URL('./' + event.deliveryId + '.tmp', import.meta.url);
              await Bun.write(pending, JSON.stringify(event));
              await rename(pending, path);
            } }] }]);
      }
    `,
      );
      const { pack } = await loadPackModule(database, entry);
      const scope = crypto.randomUUID();
      const runtime = createRuntime(pack, { scope, grants: ["create_asset"] });
      async function create(name: string) {
        const record = await runtime.invoke("create_asset", { name });
        if (!record.ok) throw new Error("Expected a native record");
        return record.report.record;
      }
      const first = await create("first");
      startWorker();
      const delivered = await waitForReceipt(first);
      expect(delivered).toMatchObject({ namespace, scope, kind: "created", recordId: first });
      expect(delivered).not.toHaveProperty("values");
      await stopWorker();
      const second = await create("after restart");
      expect(await Bun.file(join(directory, `${second}.json`)).exists()).toBe(false);
      startWorker();
      const recovered = await waitForReceipt(second);
      expect(recovered).toMatchObject({ namespace, scope, kind: "created", recordId: second });
      expect(recovered.deliveryId).not.toBe(delivered.deliveryId);
    } finally {
      try {
        await stopWorker();
      } finally {
        await database.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
  18_000,
);
