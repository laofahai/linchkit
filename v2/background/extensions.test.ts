import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { createJobStore } from "./jobs";

const url = process.env.LINCHKIT_TEST_DATABASE_URL;
test.skipIf(!url)(
  "worker runs installed evidence and analysis providers without built-in services",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const organization = crypto.randomUUID();
    const directory = await mkdtemp(join(tmpdir(), "linchkit-provider-"));
    const path = join(directory, "providers.ts");
    const workers: ReturnType<typeof Bun.spawn>[] = [];
    try {
      await writeFile(
        path,
        `
      export function createInvestigationProviders() {
        return {
          sources: { meter: { async read({ organization, query }) {
            return [{ id: organization, occurredAt: query.from, summary: "Sample meter reading" }];
          } } },
          agent: { async analyze({ observations }) {
            return { status: "no_finding", summary: "Sample reviewed", evidenceIds: observations.map(o => o.id) };
          } }
        };
      }
    `,
      );
      await migrateDatabase(database);
      const jobs = createJobStore(database.client);
      // Install a job for the other worker first. A misrouted claim exhausts its only attempt.
      const other = await jobs.enqueue({
        organization,
        key: "fixture-reading",
        maxAttempts: 1,
        request: {
          source: "fixture",
          question: "Review the fixture",
          query: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", limit: 10 },
        },
      });
      const job = await jobs.enqueue({
        organization,
        key: "meter-reading",
        request: {
          source: "meter",
          question: "Review the readings",
          query: {
            from: "2026-01-01T00:00:00Z",
            to: "2026-01-02T00:00:00Z",
            limit: 10,
          },
        },
      });
      function startWorker(fixture: boolean) {
        const worker = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            Bun.fileURLToPath(new URL("../worker.ts", import.meta.url)),
          ],
          {
            env: {
              PATH: process.env.PATH,
              DATABASE_URL: url,
              LINCHKIT_INVESTIGATION_MODULE: fixture ? "" : path,
              LINCHKIT_WORKER_FIXTURE: String(fixture),
              LINCHKIT_AI_MODEL: "",
              OPENAI_API_KEY: "",
              LINCHKIT_OPENOBSERVE_SOURCE: "",
              LINCHKIT_OBSERVATIONS_FILE: "",
              LINCHKIT_INVESTIGATION_SCHEDULES: "",
            },
            stdout: "ignore",
            stderr: "inherit",
          },
        );
        workers.push(worker);
        return worker;
      }
      async function waitForJob(id: string, worker: ReturnType<typeof Bun.spawn>) {
        const until = Date.now() + 10000;
        let record = await jobs.get(organization, id);
        while (
          worker.exitCode === null &&
          Date.now() < until &&
          (record?.status === "queued" || record?.status === "running")
        ) {
          await Bun.sleep(50);
          record = await jobs.get(organization, id);
        }
        return record;
      }
      const record = await waitForJob(job.id, startWorker(false));
      expect(record).toMatchObject({
        status: "succeeded",
        result: { source: "meter", status: "no_finding", evidence: [{ id: organization }] },
      });
      expect(await jobs.get(organization, other.id)).toMatchObject({
        status: "queued",
        attempts: 0,
      });
      expect(await waitForJob(other.id, startWorker(true))).toMatchObject({
        status: "succeeded",
        attempts: 1,
        result: { source: "fixture" },
      });
    } finally {
      for (const worker of workers) worker.kill();
      await Promise.all(workers.map((worker) => worker.exited));
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  25000,
);
