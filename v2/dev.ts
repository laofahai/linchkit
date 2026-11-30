import { createHash } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installedHost } from "./connectors/installed";
import { hostedApplication } from "./hosted-application";
import { createIdentityStore } from "./identity";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const usage =
  "Usage: bun run app:dev <app-directory> [--worker] [--port 1-65535] | <app-directory> --stop-db";
const devPassword = "LinchKit-local-development";
const pgPassword = "local-linchkit";

async function main(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      worker: { type: "boolean" },
      "stop-db": { type: "boolean" },
    },
  });
  const [directory] = positionals;
  const stopDb = values["stop-db"];
  const port = values.port === undefined ? 0 : Number(values.port);
  if (
    positionals.length !== 1 ||
    !directory ||
    (stopDb && (values.port || values.worker)) ||
    (values.port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  )
    throw new Error(usage);
  const app = await realpath(directory);
  const packPath = join(app, "pack.ts");
  const suffix = createHash("sha256").update(app).digest("hex").slice(0, 20);
  const project = `linchkit-dev-${suffix}`;
  const composeArgs = [
    ...(Bun.which("docker-compose") ? ["docker-compose"] : ["docker", "compose"]),
    "-p",
    project,
    "-f",
    fileURLToPath(new URL("./compose.yaml", import.meta.url)),
    "-f",
    fileURLToPath(new URL("./dev.compose.yaml", import.meta.url)),
  ];
  async function compose(...args: string[]) {
    const processResult = Bun.spawn([...composeArgs, ...args], {
      env: { ...process.env, LINCHKIT_DB_NAME: "linchkit", LINCHKIT_DB_PASSWORD: pgPassword },
      stdout: "pipe",
      stderr: "inherit",
    });
    const [stdout, status] = await Promise.all([
      new Response(processResult.stdout).text(),
      processResult.exited,
    ]);
    if (status !== 0) throw new Error("Docker Compose failed. Check that Docker is running.");
    return stdout.trim();
  }
  if (stopDb) {
    await compose("down");
    console.log("Development database stopped. Its volume is retained.");
    return;
  }
  await access(packPath).catch(() => {
    throw new Error(`Missing ${packPath}. Create the app with app:new first.`);
  });
  await compose("up", "-d", "--wait", "postgres");
  const address = await compose("port", "postgres", "5432");
  if (!/^127\.0\.0\.1:[0-9]+$/.test(address))
    throw new Error("Expected a loopback database address.");
  const databaseUrl = `postgres://linchkit:${pgPassword}@${address}/linchkit`;
  const database = createDatabase(databaseUrl);
  try {
    await migrateDatabase(database);
    const host = await installedHost();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: 64 * 1024,
      fetch: () => new Response(null, { status: 503 }),
    });
    let application: Awaited<ReturnType<typeof hostedApplication>> | undefined;
    try {
      application = await hostedApplication({
        database,
        host,
        modulePath: packPath,
        watch: true,
        settings: () => ({ origin: server.url, revision: "dev" }),
      }).catch((error: unknown) => {
        if (
          !host &&
          error instanceof Error &&
          /configured host|principal-aware reader/.test(error.message)
        )
          throw new Error(
            `${error.message}. Set LINCHKIT_HOST_MODULE to your host provider module.`,
          );
        throw error;
      });
      const pack = application.initialPack;
      const organization = host?.scope ?? "local";
      const username = "developer";
      const identity = createIdentityStore(database.orm);
      await identity.bootstrap({
        organization,
        username,
        password: devPassword,
        grants: [
          ...new Set([...pack.operations.map((op) => op.name), ...(pack.policyGrants ?? [])]),
        ],
      });
      if (values.worker)
        await identity.bootstrap({
          organization,
          username: "investigator",
          password: devPassword,
          role: "member",
          grants: ["investigate"],
        });
      server.reload({ fetch: application.fetch });
      console.log(
        `\n${pack.name} · ${server.url.origin}\nOrganization: ${organization}\nUser: ${username}\nLocal password: ${devPassword}\nCtrl+C stops the web server. Use app:dev <app-directory> --stop-db to stop PostgreSQL.\n`,
      );
      const worker = values.worker
        ? Bun.spawn([process.execPath, fileURLToPath(new URL("./worker.ts", import.meta.url))], {
            env: {
              ...process.env,
              DATABASE_URL: databaseUrl,
              LINCHKIT_EVENT_PACK_MODULE: packPath,
            },
            stdout: "inherit",
            stderr: "inherit",
          })
        : undefined;
      if (worker)
        console.log(
          "Worker enabled. To inspect investigation jobs, sign in as investigator with the same local password.",
        );
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        if (worker) {
          const status = await Promise.race([stopped.promise, worker.exited]);
          if (typeof status === "number" && status !== 0)
            throw new Error(`Development worker exited with status ${status}.`);
        } else await stopped.promise;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        if (worker && worker.exitCode === null) {
          worker.kill("SIGTERM");
          const timeout = setTimeout(() => worker.kill("SIGKILL"), 10_000);
          try {
            await worker.exited;
          } finally {
            clearTimeout(timeout);
          }
        }
      }
    } finally {
      await application?.close();
      await server.stop(true);
    }
  } finally {
    await database.close();
  }
}
await main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Unable to start development app.");
  process.exitCode = 1;
});
