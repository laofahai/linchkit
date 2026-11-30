import { createOpenAI } from "@ai-sdk/openai";
import { createWorkerTick } from "./background/execute";
import { loadInvestigationProviders } from "./background/extensions";
import {
  createInvestigationRunner,
  type InvestigationAgent,
  type ObservationSource,
} from "./background/investigation";
import { createJobStore } from "./background/jobs";
import { nativeWorkflowSource } from "./background/native-workflow";
import { configuredOpenObserveSource } from "./background/openobserve";
import {
  fileObservationSource,
  fixtureAgent,
  fixtureSource,
  sdkInvestigationAgent,
} from "./background/providers";
import { createScheduler, parseSchedules, runInvestigationWorker } from "./background/schedule";
import { startTelemetry } from "./background/telemetry";
import { installedHost } from "./connectors/installed";
import { createNativeEventTick } from "./events/delivery";
import { loadPackModule } from "./installed";
import { createDatabase } from "./storage/database";
import { requireCurrentStorage } from "./storage/readiness";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const database = createDatabase(databaseUrl);
const fixture = process.env.LINCHKIT_WORKER_FIXTURE === "true";
const observationFile = process.env.LINCHKIT_OBSERVATIONS_FILE;
const model = process.env.LINCHKIT_AI_MODEL;
const apiKey = process.env.OPENAI_API_KEY;
const sources = new Map<string, ObservationSource>();
let agent: InvestigationAgent | undefined;
if (fixture) {
  if (process.env.LINCHKIT_INVESTIGATION_MODULE)
    throw new Error("Fixture mode and investigation module cannot be combined");
  agent = fixtureAgent;
  sources.set("fixture", fixtureSource);
} else {
  if (observationFile) sources.set("file", fileObservationSource(observationFile));
  const openObserve = configuredOpenObserveSource(
    process.env.LINCHKIT_OPENOBSERVE_SOURCE,
    process.env.LINCHKIT_OPENOBSERVE_AUTHORIZATION,
  );
  if (openObserve) sources.set("openobserve", openObserve);
  const providers = await loadInvestigationProviders(process.env.LINCHKIT_INVESTIGATION_MODULE, {
    nativeWorkflowSource: (options) => nativeWorkflowSource(database, options),
  });
  for (const [name, source] of Object.entries(providers.sources ?? {})) {
    if (sources.has(name)) throw new Error(`Duplicate observation source: ${name}`);
    sources.set(name, source);
  }
  agent = providers.agent;
  if (!agent && model && apiKey) agent = sdkInvestigationAgent(createOpenAI({ apiKey })(model));
  if ((sources.size || agent || model) && !(sources.size && agent)) {
    throw new Error(
      "A configured worker requires both an evidence source and an investigation agent",
    );
  }
}
const run = agent ? createInvestigationRunner(sources, agent) : undefined;
const schedules = parseSchedules(process.env.LINCHKIT_INVESTIGATION_SCHEDULES);
if (schedules.some(({ source }) => !sources.has(source))) {
  throw new Error("A schedule refers to an unconfigured observation source");
}
if (!run && schedules.length)
  throw new Error("Investigation schedules require a configured worker");

const telemetry = startTelemetry("linchkit-worker");
const store = createJobStore(database.client);
const schedule = schedules.length ? createScheduler(store, schedules) : undefined;
const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  await requireCurrentStorage(database);
  console.info(
    JSON.stringify({
      event: "worker_started",
      execution: fixture ? "fixture" : run ? "model" : "idle",
    }),
  );
  const tick = run
    ? createWorkerTick(store, run, {
        worker: crypto.randomUUID(),
        sources: [...sources.keys()],
        leaseMs: 15_000,
        timeoutMs: 120_000,
        shutdown: shutdown.signal,
      })
    : null;
  const eventModulePath = process.env.LINCHKIT_EVENT_PACK_MODULE;
  const eventPack = eventModulePath
    ? await loadPackModule(database, eventModulePath, await installedHost())
    : undefined;
  const subscribers = eventPack?.definition.subscribers ?? [];
  const eventTick =
    eventPack && subscribers.length
      ? createNativeEventTick(database, {
          namespace: eventPack.pack.namespace ?? eventPack.pack.name,
          subscribers,
          shutdown: shutdown.signal,
        })
      : null;
  const investigationWork = runInvestigationWorker({
    schedule,
    tick,
    shutdown: shutdown.signal,
    onIterationFailure() {
      console.warn(JSON.stringify({ event: "worker_iteration_failed" }));
    },
  });
  await Promise.all([
    investigationWork,
    eventTick &&
      runInvestigationWorker({
        tick: eventTick,
        shutdown: shutdown.signal,
        onIterationFailure() {
          console.warn(JSON.stringify({ event: "native_event_iteration_failed" }));
        },
      }),
  ]);
} finally {
  shutdown.abort();
  await Promise.allSettled([telemetry.shutdown(), database.close()]);
}
