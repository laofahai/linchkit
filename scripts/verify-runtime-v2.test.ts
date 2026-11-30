import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("./verify-runtime-v2.ts", import.meta.url).pathname;

async function run(args: string[], path: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    env: { PATH: path, DATABASE_URL: "postgres://production.invalid/never-use" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("help works without Docker and describes complete verification and exits", async () => {
  const result = await run(["--help"], "/nonexistent");
  expect(result.code).toBe(0);
  const help = JSON.parse(result.stdout);
  expect(help.command).toBe("bun run v2:verify");
  expect(help.phases).toContain("async-host-flow-crash");
  expect(help.exitCodes).toMatchObject({ success: 0, failure: 1, usage: 2, interrupted: 130 });
  expect(result.stderr).toBe("");
});

test("unknown flags fail before touching Docker", async () => {
  const result = await run(["--skip-database"], "/nonexistent");
  expect(result.code).toBe(2);
  expect(result.stdout).toContain('"code":"INVALID_ARGUMENT"');
  expect(result.stdout).not.toContain("production.invalid");
});

test("missing Docker fails with actionable structured diagnostics", async () => {
  const result = await run([], "/nonexistent");
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('"code":"DOCKER_UNAVAILABLE"');
  expect(result.stdout).toContain("Docker Desktop");
  expect(result.stdout).not.toContain("production.invalid");
});

test("failure after container creation removes only the returned container ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "linchkit-verify-test-"));
  try {
    const trace = join(directory, "commands");
    const docker = join(directory, "docker");
    await Bun.write(
      docker,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${trace}'
case "$1" in
  info) exit 0 ;;
  run) printf 'abcdef123456\\n' ;;
  port) printf '0.0.0.0:5432\\n' ;;
  rm) exit 0 ;;
  *) exit 1 ;;
esac
`,
    );
    await chmod(docker, 0o700);
    const result = await run([], directory);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"code":"UNSAFE_PORT_BINDING"');
    const commands = await Bun.file(trace).text();
    expect(commands).toContain("--publish 127.0.0.1::5432");
    expect(commands).toContain("rm --force --volumes abcdef123456");
    expect(commands).not.toContain("production.invalid");
    expect(commands).not.toContain("prune");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("termination interrupts the active process group and cleans its temporary container", async () => {
  const directory = await mkdtemp(join(tmpdir(), "linchkit-verify-signal-"));
  const trace = join(directory, "commands");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const docker = join(directory, "docker");
    await Bun.write(
      docker,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${trace}'
case "$1" in
  info) exit 0 ;;
  run) printf 'abcdef123456\\n' ;;
  port) printf '127.0.0.1:54321\\n' ;;
  exec) /bin/sleep 30 ;;
  rm) exit 0 ;;
  *) exit 1 ;;
esac
`,
    );
    await chmod(docker, 0o700);
    child = Bun.spawn([process.execPath, "--no-env-file", script], {
      env: { PATH: directory },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline = Date.now() + 3000;
    while (
      !(await Bun.file(trace).exists()) ||
      !(await Bun.file(trace).text()).includes("pg_isready")
    ) {
      if (Date.now() > deadline)
        throw new Error("Fixture failed to reach database readiness check");
      await Bun.sleep(10);
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    const stdout = await new Response(child.stdout).text();
    expect(stdout).toContain('"code":"INTERRUPTED"');
    expect(stdout).toContain('"phase":"cleanup","status":"passed"');
    expect(await Bun.file(trace).text()).toContain("rm --force --volumes abcdef123456");
  } finally {
    child?.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
});

test("termination during cleanup allows removal to finish and preserves signal exit code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "linchkit-verify-cleanup-"));
  try {
    const trace = join(directory, "commands");
    const docker = join(directory, "docker");
    await Bun.write(
      docker,
      `#!/bin/sh
case "$1" in
  info) exit 0 ;;
  run) printf 'abcdef123456\\n' ;;
  port) printf '0.0.0.0:5432\\n' ;;
  rm)
    kill -TERM "$PPID"
    /bin/sleep 0.1
    printf 'removed\\n' >> '${trace}'
    exit 0 ;;
  *) exit 1 ;;
esac
`,
    );
    await chmod(docker, 0o700);
    const result = await run([], directory);
    expect(result.code).toBe(143);
    expect(result.stdout).toContain('"phase":"cleanup","status":"passed"');
    expect(await Bun.file(trace).text()).toBe("removed\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  { failure: "port", code: "UNSAFE_PORT_BINDING", removals: 2 },
  { failure: "run", code: "DOCKER_UNAVAILABLE", removals: 1 },
  { failure: "cleanup", code: "CLEANUP_FAILED", removals: 2 },
])("independent fixtures clean owned resources after $failure failure", async ({
  failure,
  code,
  removals,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "linchkit-verify-pair-"));
  try {
    const trace = join(directory, "commands");
    const marker = join(directory, "runtime-created");
    const docker = join(directory, "docker");
    await Bun.write(
      docker,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${trace}'
case "$1" in
  info) exit 0 ;;
  run)
    if [ -f '${marker}' ]; then
      if [ '${failure}' = 'run' ]; then exit 1; fi
      printf 'defabc654321\\n';
    else printf 'created' > '${marker}'; printf 'abcdef123456\\n'; fi ;;
  port)
    if [ "$2" = 'abcdef123456' ]; then printf '127.0.0.1:54321\\n';
    else printf '0.0.0.0:54322\\n'; fi ;;
  exec)
    case "$*" in *host_verify*) exit 1 ;; *) exit 0 ;; esac ;;
  inspect) printf 'No such object\\n' >&2; exit 1 ;;
  rm)
    if [ '${failure}' = 'cleanup' ] && [ "$4" = 'defabc654321' ]; then exit 1; fi
    exit 0 ;;
  *) exit 1 ;;
esac
`,
    );
    await chmod(docker, 0o700);
    const result = await run([], directory);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`"code":"${code}"`);
    const commands = await Bun.file(trace).text();
    expect(commands.match(/run --detach/g)).toHaveLength(2);
    expect(commands).toContain("rm --force --volumes abcdef123456");
    expect(commands.match(/rm --force --volumes/g)).toHaveLength(removals);
    if (removals === 2) expect(commands).toContain("rm --force --volumes defabc654321");
    expect(commands).not.toContain("prune");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
