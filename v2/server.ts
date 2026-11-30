import { startTelemetry } from "./background/telemetry";
import { httpOrigin } from "./channel-client";
import { installedHost } from "./connectors/installed";
import { hostedApplication } from "./hosted-application";
import { githubBuildSource } from "./releases/github";
import { createReleaseVerifier } from "./releases/verify";
import { createDatabase } from "./storage/database";
import { requireCurrentStorage } from "./storage/readiness";

export async function startHosted(config: { databaseUrl: string; hostname: string; port: number }) {
  const env = process.env;
  const origin = httpOrigin(env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${config.port}`);
  const revision = env.LINCHKIT_RELEASE_REVISION ?? "dev";
  const database = createDatabase(config.databaseUrl);
  const telemetry = startTelemetry("linchkit-web");
  let application: Awaited<ReturnType<typeof hostedApplication>> | undefined;
  try {
    await requireCurrentStorage(database);
    const host = await installedHost(env);
    const watch = env.LINCHKIT_PACK_HOT_RELOAD === "true";
    if (watch && !env.LINCHKIT_PACK_MODULE)
      throw new Error("Hot reload requires LINCHKIT_PACK_MODULE");
    if (watch && env.GITHUB_RELEASE_REPOSITORY)
      throw new Error(
        "Build verification requires an immutable pack; use a separate hot-reload deployment",
      );
    application = await hostedApplication({
      database,
      host,
      modulePath: env.LINCHKIT_PACK_MODULE,
      watch,
      coordinateReleases: env.LINCHKIT_RELEASE_COORDINATION === "true",
      settings(pack) {
        const releases = env.GITHUB_RELEASE_REPOSITORY
          ? {
              scope: required("GITHUB_RELEASE_ORGANIZATION"),
              verifier: createReleaseVerifier({
                database,
                revision,
                version: pack.version,
                buildSource: githubBuildSource({
                  repository: env.GITHUB_RELEASE_REPOSITORY,
                  workflowId: required("GITHUB_RELEASE_WORKFLOW_ID"),
                  token: env.GITHUB_RELEASE_TOKEN,
                }),
              }),
            }
          : undefined;
        return {
          origin,
          revision,
          releases,
        };
      },
    });
    const server = Bun.serve({
      hostname: config.hostname,
      port: config.port,
      maxRequestBodySize: 64 * 1024,
      fetch: application.fetch,
    });
    console.log(JSON.stringify({ event: "web_ready", port: server.port, revision }));
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => void server.stop(true), 8000);
      deadline.unref();
      try {
        await Promise.all([application?.close(), server.stop()]);
      } finally {
        clearTimeout(deadline);
        await Promise.all([database.close(), telemetry.shutdown()]);
      }
    };
    const shutdown = () => {
      void stop().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    await application?.close();
    await Promise.all([database.close(), telemetry.shutdown()]);
    throw error;
  }
}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
