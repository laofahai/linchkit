import type { InvestigationEnvironment } from "../../../v2/sdk";
import { createInvestigationProviders as receivingSources } from "../../../v2/templates/receiving-observations";
import { codexInvestigationAgent } from "../runtime/codex-investigation";

// Opt-in analysis of the disposable receiving rehearsal.
export function createInvestigationProviders(environment: InvestigationEnvironment) {
  return { ...receivingSources(environment), agent: codexInvestigationAgent };
}
