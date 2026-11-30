import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { InvestigationAgent, ObservationSource } from "./investigation";
import type { nativeWorkflowSource } from "./native-workflow";

export interface InvestigationEnvironment {
  nativeWorkflowSource(options: Parameters<typeof nativeWorkflowSource>[1]): ObservationSource;
}

/** Installed by the operator in the worker process. */
export interface InvestigationProviders {
  sources?: Record<string, ObservationSource>;
  agent?: InvestigationAgent;
}

export async function loadInvestigationProviders(
  modulePath?: string,
  environment?: InvestigationEnvironment,
): Promise<InvestigationProviders> {
  if (!modulePath) return {};
  if (!isAbsolute(modulePath)) throw new Error("Investigation module path must be absolute");
  const module = await import(pathToFileURL(modulePath).href);
  if (typeof module.createInvestigationProviders !== "function") {
    throw new Error("Investigation module must export createInvestigationProviders");
  }
  const providers = await module.createInvestigationProviders(environment);
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    throw new Error("Invalid investigation providers");
  }
  if (providers.agent !== undefined && typeof providers.agent?.analyze !== "function") {
    throw new Error("Invalid investigation agent");
  }
  if (providers.sources !== undefined) {
    const sources = providers.sources as InvestigationProviders["sources"];
    if (
      !sources ||
      Object.getPrototypeOf(sources) !== Object.prototype ||
      Object.entries(sources).some(
        ([name, source]) =>
          !/^[a-z][a-z0-9_-]{0,119}$/.test(name) || typeof source?.read !== "function",
      )
    ) {
      throw new Error("Invalid observation sources");
    }
  }
  if (!providers.agent && !Object.keys(providers.sources ?? {}).length) {
    throw new Error("Investigation module has no providers");
  }
  return providers;
}
