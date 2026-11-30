import { type BootstrapInput, IdentityError, type IdentityStore } from "./index";

export async function bootstrapFromStdin(identity: IdentityStore) {
  let input: BootstrapInput;
  try {
    const decoded: unknown = JSON.parse(await Bun.stdin.text());
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("Invalid input shape.");
    }
    input = decoded;
  } catch {
    throw new IdentityError("invalid_input", "Provide one JSON object on standard input.");
  }
  return identity.bootstrap(input);
}
