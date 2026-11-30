import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { HostProvider } from "./connectors/installed";
import type { IndustryPack } from "./core";
import { createLoginLimits, hostedHandler } from "./hosted";
import { installedPack, loadPackModule, type PackDefinition } from "./installed";
import { reconcileModuleRetention } from "./module-retention";
import { persistedPackDefinition, recordPackContract } from "./pack-contract";
import { createPackReloader } from "./pack-reload";
import {
  activeRelease,
  prepareRelease,
  ReleaseActivationError,
  type ReleaseCandidate,
  releaseModelDigest,
} from "./releases/activation";
import { isCurrentNativeWriter } from "./storage/pack-contract";

type HostedOptions = Parameters<typeof hostedHandler>[0];

export async function hostedApplication(options: {
  database: HostedOptions["database"];
  modulePath?: string;
  host?: HostProvider;
  watch: boolean;
  coordinateReleases?: boolean;
  settings(pack: IndustryPack): Pick<HostedOptions, "origin" | "revision" | "releases">;
}) {
  const { database, modulePath, host } = options;
  if (options.coordinateReleases && (options.watch || !modulePath))
    throw new Error("Coordinated activation requires an immutable installed pack");
  const loginLimits = createLoginLimits();
  type Snapshot = {
    pack: IndustryPack;
    handler: ReturnType<typeof hostedHandler>;
    candidate?: ReleaseCandidate;
  };
  const state: { current?: Snapshot } = {};

  async function activate(
    pack: IndustryPack,
    definition?: PackDefinition,
    assertCurrent?: () => void,
  ) {
    const settings = options.settings(pack);
    if (
      options.coordinateReleases &&
      (!pack.namespace?.trim() || !settings.revision.trim() || settings.revision === "dev")
    )
      throw new Error(
        "Coordinated activation requires an immutable revision and explicit namespace",
      );
    let generation: string | undefined;
    if (options.watch) {
      generation = crypto.randomUUID();
    } else if (pack.composition || (settings.revision && settings.revision !== "dev")) {
      // Replicas of an immutable release must accept the same prepared actions.
      generation = createHash("sha256")
        .update(
          JSON.stringify([
            settings.revision,
            pack.namespace ?? pack.name,
            pack.version,
            ...(pack.composition ? [pack.composition.modules] : []),
          ]),
        )
        .digest("hex");
    }
    const handler = hostedHandler({
      ...settings,
      database,
      host,
      pack,
      generation,
      loginLimits,
      ...(definition && {
        nativeWriterReady: () =>
          isCurrentNativeWriter(database.orm, {
            namespace: pack.namespace ?? pack.name,
            version: pack.version,
          }),
      }),
    });
    let expectedModelDigest: string | undefined;
    if (definition)
      await recordPackContract(database, definition, (current) => {
        assertCurrent?.();
        const effective = reconcileModuleRetention(
          current ? (JSON.parse(current.manifest) as PackDefinition) : undefined,
          persistedPackDefinition(definition),
        );
        expectedModelDigest = releaseModelDigest(current?.manifest ?? JSON.stringify(effective));
        if (
          options.coordinateReleases &&
          current &&
          !isDeepStrictEqual(JSON.parse(current.manifest), effective)
        )
          throw new ReleaseActivationError(
            "release_schema_changed",
            "Coordinated code releases must keep the admitted model and pack version. Apply model changes through a separate planned schema release with operator draining before starting this candidate.",
          );
      });
    const candidate =
      options.coordinateReleases && generation && pack.namespace
        ? {
            namespace: pack.namespace,
            version: pack.version,
            revision: settings.revision,
            generation,
          }
        : undefined;
    if (candidate) {
      if (!expectedModelDigest) throw new Error("Coordinated release requires a validated model");
      await prepareRelease(database, candidate, expectedModelDigest);
    }
    state.current = { pack, handler, candidate };
  }

  let watcher: Awaited<ReturnType<typeof createPackReloader>> | undefined;
  if (options.watch && modulePath) {
    watcher = await createPackReloader({
      database,
      modulePath,
      host,
      onActivate: activate,
      onError: (error) =>
        console.error(`Pack update rejected: ${error.message}. The previous model remains active.`),
    });
  } else if (modulePath) {
    const candidate = await loadPackModule(database, modulePath, host);
    await activate(candidate.pack, candidate.definition);
  } else {
    await activate(await installedPack(database));
  }
  const initial = state.current;
  if (!initial) throw new Error("Application model did not activate");
  return {
    initialPack: initial.pack,
    async fetch(request: Request) {
      // Capture before admission; a request admitted here keeps its handler through cutover.
      const snapshot = state.current ?? initial;
      const pathname = new URL(request.url).pathname;
      if (snapshot.candidate && !(request.method === "GET" && pathname === "/healthz")) {
        const readiness = request.method === "GET" && pathname === "/readyz";
        let code: string | undefined;
        try {
          if (
            (await activeRelease(database, snapshot.candidate.namespace))?.generation !==
            snapshot.candidate.generation
          )
            code = readiness ? "release_standby" : "model_changed";
        } catch {
          code = "release_unavailable";
        }
        if (code)
          return Response.json(
            {
              ok: false,
              error: code,
              ...(readiness && { candidate: snapshot.candidate }),
            },
            {
              status: 503,
              headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Request-Id": crypto.randomUUID(),
              },
            },
          );
      }
      return snapshot.handler(request);
    },
    close: () => watcher?.close(),
  };
}
