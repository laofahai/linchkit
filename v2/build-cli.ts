import { resolve } from "node:path";

// Default output is local and ignored. Tests and packaging can choose a staging path.
const [, , destination, ...rest] = Bun.argv;
if (rest.length) throw new Error("Usage: bun build-cli.ts [output-file]");
const target = destination ? resolve(destination) : resolve(import.meta.dir, "dist/linchkit");
const build = Bun.spawn(
  [
    process.execPath,
    "--no-env-file",
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-package-json",
    "--define",
    "LINCHKIT_STANDALONE=true",
    resolve(import.meta.dir, "cli.ts"),
    "--outfile",
    target,
  ],
  { stdout: "inherit", stderr: "inherit" },
);
process.exitCode = await build.exited;
