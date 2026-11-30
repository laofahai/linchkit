import type { InvestigationEnvironment, InvestigationProviders } from "../sdk";
import { createPack } from "./receiving";

export function createInvestigationProviders(
  environment: InvestigationEnvironment,
): InvestigationProviders {
  const organization = process.env.LINCHKIT_INVESTIGATION_ORGANIZATION;
  if (!organization?.trim()) throw new Error("LINCHKIT_INVESTIGATION_ORGANIZATION is required");
  const pack = createPack();
  return {
    sources: {
      "receiving-records": environment.nativeWorkflowSource({
        organization,
        namespace: pack.namespace,
        entity: pack.entities[0],
        compareFields: ["label", "quantity"],
      }),
    },
  };
}
