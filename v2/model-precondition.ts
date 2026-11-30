export interface ActionModelVersion {
  version: string;
  generation?: string;
}

export class NativeWriterFenced extends Error {
  override name = "NativeWriterFenced";

  constructor() {
    super("The admitted application version has changed");
  }
}

export const actorScopeHeader = "X-LinchKit-Actor-Scope";
export const versionToken = (version: string) => encodeURIComponent(version.toWellFormed());

export function modelPrecondition(
  model: ActionModelVersion,
  actorScope?: string,
): Record<string, string> {
  const version: Record<string, string> = model.generation
    ? { "X-LinchKit-Generation": model.generation }
    : { "X-LinchKit-Model-Version": versionToken(model.version) };
  return { ...version, ...(actorScope && { [actorScopeHeader]: actorScope }) };
}
