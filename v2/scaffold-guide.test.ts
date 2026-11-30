import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a fresh application carries an agent guide and preserves existing project instructions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lk-agent-guide-"));
  const scaffold = (target: string) =>
    Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "scaffold.ts"), target, "native"],
      {
        stdout: "ignore",
        stderr: "pipe",
      },
    ).exited;
  try {
    const fresh = join(directory, "fresh");
    expect(await scaffold(fresh)).toBe(0);
    const guide = await readFile(join(fresh, "AGENTS.md"), "utf8");
    expect(guide).toContain("AI agents are primary developers");
    expect(guide).toContain("pack.ts");
    expect(guide).toContain("v2:verify");
    expect(guide).toContain("sdk.ts");
    expect(guide).toContain(import.meta.dir);

    const custom = join(directory, "custom");
    await mkdir(custom);
    await writeFile(join(custom, "AGENTS.md"), "Existing application rules\n");
    expect(await scaffold(custom)).toBe(0);
    expect(await readFile(join(custom, "AGENTS.md"), "utf8")).toBe("Existing application rules\n");
    expect(await scaffold(custom)).not.toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
