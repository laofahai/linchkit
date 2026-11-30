import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const image = "postgres:16.13-alpine";
const phases = [
  "tooling-tests",
  "lint",
  "typecheck",
  "build-web",
  "tests",
  "native-flow-crash",
  "flow-replicas",
  "async-host-flow-crash",
];
const exitCodes = { success: 0, failure: 1, usage: 2, interrupted: 130, terminated: 143 };
const report = (value: Record<string, unknown>) => console.log(JSON.stringify(value));

class VerificationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) {
  report({
    command: "bun run v2:verify",
    description:
      "Full Runtime v2 verification with an automatically provisioned disposable database",
    requirements: [
      "Bun and installed repository dependencies",
      "Running Docker Engine or Docker Desktop",
    ],
    phases,
    database: {
      image,
      servers: 2,
      binding: "independent 127.0.0.1 random host ports",
      cleanup: "always",
    },
    buildOutput: "v2/web/dist is refreshed and retained as the standard reusable frontend build",
    environment:
      "All database URLs are generated; existing database URLs are ignored. Phase commands use --no-env-file.",
    output: "JSON Lines: phase, diagnostic, error, result; no credentials",
    exitCodes,
  });
  process.exit(0);
}
if (args.length) {
  report({ type: "error", code: "INVALID_ARGUMENT", message: "Use bun run v2:verify [--help]" });
  process.exit(exitCodes.usage);
}

const owner = crypto.randomUUID();
const label = "io.linchkit.v2-verification";
const password = crypto.randomUUID();
type Fixture = { name: string; database: string; id?: string; requested: boolean };
const fixtures: Fixture[] = ["runtime_verify", "host_verify"].map((database) => ({
  name: `linchkit-v2-verify-${owner}-${database}`,
  database,
  requested: false,
}));
let active: ReturnType<typeof Bun.spawn> | undefined;
let activeCleanup = false;
let interrupted = 0;
let currentPhase = "docker";
let cleanupPromise: Promise<void> | undefined;

// Only pass process configuration needed by local commands. Never inherit target URLs or tokens.
const environment: Record<string, string> = { NO_COLOR: "1", FORCE_COLOR: "0" };
for (const key of ["PATH", "HOME", "USER", "TMPDIR", "TMP", "TEMP"]) {
  const value = process.env[key];
  if (value !== undefined) environment[key] = value;
}

function stopChild() {
  if (!active) return;
  try {
    // Include probe grandchildren, including deliberately SIGSTOP'ed crash workers.
    process.kill(-active.pid, "SIGKILL");
  } catch {
    if (active.exitCode === null && active.signalCode === null) active.kill("SIGKILL");
  }
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = code;
    if (!activeCleanup) stopChild();
  });
}

function sanitize(value: string) {
  return stripVTControlCharacters(value)
    .replaceAll(password, "[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[database URL redacted]")
    .slice(-8000);
}

async function command(
  argv: string[],
  options: { timeout?: number; docker?: boolean; cleanup?: boolean } = {},
) {
  if (interrupted && !options.cleanup)
    throw new VerificationError("INTERRUPTED", "Verification interrupted");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn(argv, {
      cwd: root,
      // Docker must retain its selected engine context; runtime commands get the isolated environment.
      env: options.docker ? process.env : environment,
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    throw new VerificationError(
      options.docker ? "DOCKER_UNAVAILABLE" : "COMMAND_UNAVAILABLE",
      options.docker
        ? "Install and start Docker Desktop or Docker Engine, then rerun bun run v2:verify."
        : "Install repository dependencies with bun install, then rerun bun run v2:verify.",
    );
  }
  active = child;
  activeCleanup = options.cleanup ?? false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopChild();
  }, options.timeout ?? 180_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (interrupted && !options.cleanup)
      throw new VerificationError("INTERRUPTED", "Verification interrupted");
    if (timedOut) throw new VerificationError("PHASE_TIMEOUT", "Phase exceeded its time limit");
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    active = undefined;
    activeCleanup = false;
  }
}

async function required(argv: string[], options: { docker?: boolean; timeout?: number } = {}) {
  const result = await command(argv, options);
  if (result.code !== 0) {
    report({
      type: "diagnostic",
      phase: currentPhase,
      detail: sanitize(result.stderr + result.stdout),
    });
    throw new VerificationError(
      currentPhase === "docker" ? "DOCKER_UNAVAILABLE" : "PHASE_FAILED",
      currentPhase === "docker"
        ? "Start Docker Desktop or Docker Engine and ensure docker info succeeds; rerun bun run v2:verify."
        : `Phase ${currentPhase} failed (exit ${result.code}). Fix the diagnostic and rerun bun run v2:verify.`,
    );
  }
  return result;
}

function cleanup() {
  cleanupPromise ??= (async () => {
    if (!fixtures.some(({ requested }) => requested)) return;
    currentPhase = "cleanup";
    report({ type: "phase", phase: currentPhase, status: "started" });
    const failures: string[] = [];
    for (const fixture of fixtures.toReversed()) {
      if (!fixture.requested) continue;
      try {
        await removeFixture(fixture);
      } catch (error) {
        failures.push(error instanceof VerificationError ? error.message : fixture.name);
      }
    }
    if (failures.length) throw new VerificationError("CLEANUP_FAILED", failures.join("; "));
    report({ type: "phase", phase: currentPhase, status: "passed" });
  })();
  return cleanupPromise;
}

async function removeFixture(fixture: Fixture) {
  let reference = fixture.id;
  // A signal can arrive after Docker creates the container but before it returns the ID.
  if (!reference) {
    const check = await command(
      ["docker", "inspect", "--format", `{{ index .Config.Labels "${label}" }}`, fixture.name],
      { docker: true, cleanup: true, timeout: 30_000 },
    );
    if (check.code === 0 && check.stdout.trim() === owner) reference = fixture.name;
    else if (check.code !== 0 && check.stderr.includes("No such")) return;
    else
      throw new VerificationError(
        "CLEANUP_FAILED",
        "Could not confirm ownership of the temporary container",
      );
  }
  const removed = await command(["docker", "rm", "--force", "--volumes", reference], {
    docker: true,
    cleanup: true,
    timeout: 30_000,
  });
  if (removed.code !== 0) {
    throw new VerificationError(
      "CLEANUP_FAILED",
      `Remove the owned temporary container with docker rm --force --volumes ${reference}`,
    );
  }
}

async function provision() {
  report({ type: "phase", phase: currentPhase, status: "started" });
  await required(["docker", "info", "--format", "{{.ServerVersion}}"], {
    docker: true,
    timeout: 30_000,
  });
  // Provision sequentially so a failure always leaves a complete ownership trail for cleanup.
  const urls: string[] = [];
  for (const fixture of fixtures) urls.push(await provisionFixture(fixture));
  const [databaseUrl, hostDatabaseUrl] = urls;
  if (
    !databaseUrl ||
    !hostDatabaseUrl ||
    new URL(databaseUrl).port === new URL(hostDatabaseUrl).port
  ) {
    throw new VerificationError(
      "DATABASE_ISOLATION_FAILED",
      "Runtime and host fixtures require separate PostgreSQL server ports",
    );
  }
  for (const key of [
    "DATABASE_URL",
    "LINCHKIT_V2_TEST_DATABASE_URL",
    "LINCHKIT_TEST_DATABASE_URL",
    "LINCHKIT_STORAGE_TEST_URL",
  ])
    environment[key] = databaseUrl;
  environment.LINCHKIT_V2_HOST_TEST_DATABASE_URL = hostDatabaseUrl;
  report({
    type: "phase",
    phase: currentPhase,
    status: "passed",
    image,
    isolated: true,
    servers: 2,
  });
}

async function provisionFixture(fixture: Fixture) {
  fixture.requested = true;
  const created = await required(
    [
      "docker",
      "run",
      "--detach",
      "--name",
      fixture.name,
      "--label",
      `${label}=${owner}`,
      "--publish",
      "127.0.0.1::5432",
      "--env",
      "POSTGRES_USER=linchkit",
      "--env",
      `POSTGRES_PASSWORD=${password}`,
      "--env",
      "POSTGRES_DB=postgres",
      image,
    ],
    { docker: true },
  );
  const id = created.stdout.trim();
  if (!/^[a-f0-9]{12,64}$/.test(id))
    throw new VerificationError(
      "INVALID_CONTAINER_ID",
      "Docker returned an invalid temporary container ID",
    );
  fixture.id = id;
  const published = await required(["docker", "port", id, "5432/tcp"], { docker: true });
  const match = /^127\.0\.0\.1:(\d+)$/.exec(published.stdout.trim());
  const port = Number(match?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VerificationError(
      "UNSAFE_PORT_BINDING",
      "The disposable database must bind only to a random loopback port",
    );
  }
  const deadline = Date.now() + 60_000;
  while (true) {
    const ready = await command(
      [
        "docker",
        "exec",
        id,
        "pg_isready",
        "--host=127.0.0.1",
        "--username=linchkit",
        "--dbname=postgres",
      ],
      { docker: true, timeout: 10_000 },
    );
    if (ready.code === 0) break;
    if (Date.now() >= deadline)
      throw new VerificationError(
        "DATABASE_START_TIMEOUT",
        "The temporary PostgreSQL database did not become ready within 60 seconds",
      );
    await Bun.sleep(250);
  }
  await required(["docker", "exec", id, "createdb", "--username=linchkit", fixture.database], {
    docker: true,
  });
  return `postgres://linchkit:${password}@127.0.0.1:${port}/${fixture.database}`;
}

async function phase(name: string, argv: string[]) {
  currentPhase = name;
  const started = Date.now();
  report({ type: "phase", phase: name, status: "started" });
  const result = await required(argv);
  const output = stripVTControlCharacters(result.stderr + result.stdout);
  const summary = [...output.matchAll(/^\s*\d+ (?:pass|fail|skip|expect\(\) calls).*$/gm)].map(
    ([line]) => line.trim(),
  );
  if (name === "tests" && /^\s*[1-9]\d* skip\b/m.test(output)) {
    throw new VerificationError(
      "TESTS_SKIPPED",
      "Runtime v2 verification is incomplete: tests were skipped despite the disposable database fixture",
    );
  }
  report({
    type: "phase",
    phase: name,
    status: "passed",
    durationMs: Date.now() - started,
    ...(summary.length ? { summary } : {}),
  });
}

let resultCode = 0;
const started = Date.now();
try {
  await provision();
  const bun = [process.execPath, "--no-env-file"];
  await phase("tooling-tests", [...bun, "test", "scripts/verify-runtime-v2.test.ts"]);
  await phase("lint", [
    ...bun,
    "node_modules/@biomejs/biome/bin/biome",
    "check",
    "v2",
    "scripts/verify-runtime-v2.ts",
    "scripts/verify-runtime-v2.test.ts",
  ]);
  await phase("typecheck", [
    ...bun,
    "node_modules/typescript/bin/tsc",
    "--project",
    "v2/tsconfig.json",
  ]);
  await phase("build-web", [...bun, "v2/frontend/build.tsx"]);
  await phase("tests", [...bun, "test", "./v2/"]);
  for (const probe of ["native-flow-crash", "flow-replicas", "async-host-flow-crash"]) {
    await phase(probe, [...bun, `spikes/rewrite-validation/runtime/${probe}.ts`]);
  }
} catch (error) {
  resultCode = interrupted || 1;
  report({
    type: "error",
    phase: currentPhase,
    code: error instanceof VerificationError ? error.code : "VERIFICATION_FAILED",
    message: error instanceof VerificationError ? error.message : "Unexpected verification failure",
  });
} finally {
  try {
    await cleanup();
  } catch (error) {
    resultCode ||= 1;
    report({
      type: "error",
      phase: "cleanup",
      code: "CLEANUP_FAILED",
      message:
        error instanceof VerificationError
          ? error.message
          : `Inspect temporary containers with ownership label ${label}=${owner} and remove them after checking ownership.`,
    });
  }
}
resultCode = interrupted || resultCode;
report({
  type: "result",
  status: resultCode ? "failed" : "passed",
  exitCode: resultCode,
  durationMs: Date.now() - started,
});
process.exit(resultCode);
