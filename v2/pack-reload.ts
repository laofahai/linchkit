import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HostProvider } from "./connectors/installed";
import type { IndustryPack } from "./core";
import { installPackFactory, type PackDefinition } from "./installed";
import { PackCompositionError } from "./module-composition";
import { reconcileModuleRetention } from "./module-retention";
import { assertCompatible } from "./pack-contract";
import type { Database } from "./storage/database";

function stamp(path: string) {
  try {
    const info = statSync(path, { bigint: true, throwIfNoEntry: false });
    return info ? `${info.ino}/${info.size}/${info.mtimeNs}/${info.ctimeNs}` : "missing";
  } catch {
    return "unreadable";
  }
}

const supported = new Map<string, Bun.JavaScriptLoader>([
  [".ts", "ts"],
  [".mts", "ts"],
  [".cts", "ts"],
  [".tsx", "tsx"],
  [".js", "js"],
  [".mjs", "js"],
  [".cjs", "js"],
  [".jsx", "jsx"],
]);
const sdk = fileURLToPath(new URL("./sdk.ts", import.meta.url));

/** Track the application's local module graph. SDK and installed packages keep process-wide identity. */
function discover(path: string, tracked: Map<string, string>, modules: Set<string>) {
  tracked.set(path, stamp(path));
  const real = realpathSync(path);
  if (modules.has(real) || real === sdk || real.includes("/node_modules/")) return;
  modules.add(real);
  tracked.set(real, stamp(real));
  const loader = supported.get(extname(real));
  if (!loader) return;
  const imports = new Bun.Transpiler({ loader }).scanImports(readFileSync(real, "utf8"));
  for (const { path: source } of imports) {
    if (source.startsWith("node:") || source.startsWith("bun:")) continue;
    const target = source.startsWith("file:") ? fileURLToPath(source) : source;
    let resolved: string;
    try {
      resolved = Bun.resolveSync(target, dirname(real));
    } catch {
      if (!target.startsWith(".") && !isAbsolute(target))
        throw new Error("Cannot resolve a package dependency");
      // Recover when the edited import refers to a file that has not been saved yet.
      const unresolved = resolve(dirname(real), target);
      tracked.set(unresolved, stamp(unresolved));
      for (const suffix of [...supported.keys(), ".json"]) {
        for (const candidate of [unresolved + suffix, join(unresolved, `index${suffix}`)]) {
          tracked.set(candidate, stamp(candidate));
        }
      }
      throw new Error("Cannot resolve an imported application module");
    }
    if (isAbsolute(resolved) && !resolved.includes("/node_modules/"))
      discover(resolved, tracked, modules);
  }
}

interface Options {
  database: Database;
  modulePath: string;
  host?: HostProvider;
  onActivate(pack: IndustryPack, definition: PackDefinition, assertCurrent: () => void): void;
  onError?(error: Error): void;
}

class SupersededPack extends Error {}

export async function createPackReloader(options: Options) {
  const { modulePath } = options;
  if (!isAbsolute(modulePath) || dirname(modulePath) === "/")
    throw new Error("Expected a trusted absolute pack path");
  let previous: PackDefinition | undefined;
  let observed = new Map<string, string>();
  let stopped = false;
  let running: Promise<void> | undefined;

  async function reload() {
    const tracked = new Map<string, string>();
    const modules = new Set<string>();
    const assertCurrent = () => {
      if (stopped || [...tracked].some(([path, before]) => stamp(path) !== before)) {
        throw new SupersededPack("Pack files changed before activation");
      }
    };
    try {
      discover(modulePath, tracked, modules);
      // Bun shares require.cache between ESM and CommonJS. Existing requests retain
      // their captured operation functions while this import evaluates fresh dependencies.
      for (const path of modules) delete require.cache[path];
      const { createPack } = await import(pathToFileURL(realpathSync(modulePath)).href);
      const candidate = await installPackFactory(options.database, createPack, options.host);
      assertCurrent();
      if (previous)
        assertCompatible(previous, reconcileModuleRetention(previous, candidate.definition));
      await options.onActivate(candidate.pack, candidate.definition, assertCurrent);
      previous = candidate.definition;
    } catch (error) {
      if (error instanceof SupersededPack) return;
      if (error instanceof PackCompositionError) {
        if (!previous) throw error;
        options.onError?.(error);
        return;
      }
      if (!previous) {
        if (
          !options.host &&
          error instanceof Error &&
          /configured host|principal-aware reader/.test(error.message)
        )
          throw new Error("Pack requires a configured host");
        if (error instanceof Error && error.message.includes("requires a migration")) throw error;
        throw new Error("Initial pack failed to load or validate");
      }
      const publicError = new Error(
        error instanceof Error && error.message.includes("requires a migration")
          ? "Persisted model change requires a migration"
          : "Pack update failed to load or validate",
      );
      options.onError?.(publicError);
    } finally {
      observed = tracked;
    }
  }
  // A short stat poll also notices atomic saves and changes to bind-mounted files.
  do {
    await reload();
  } while (!previous);
  const poll = setInterval(() => {
    if (stopped || running || ![...observed].some(([path, before]) => stamp(path) !== before))
      return;
    running = reload().finally(() => {
      running = undefined;
    });
  }, 250);
  return {
    async close() {
      stopped = true;
      clearInterval(poll);
      await running;
    },
  };
}
