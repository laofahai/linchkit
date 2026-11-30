import { parseArgs } from "node:util";
import { activateRelease, ReleaseActivationError, releaseStatus } from "./releases/activation";
import { createDatabase } from "./storage/database";
import { requireCurrentStorage } from "./storage/readiness";

const help = {
  commands: [
    {
      command: "status",
      arguments: ["namespace"],
      description: "Inspect active and prepared release identities",
    },
    {
      command: "activate",
      arguments: ["namespace", "generation"],
      options: {
        from: {
          required: true,
          value: "expected active generation, or none for initial activation",
        },
      },
      description:
        "Publish a prepared candidate using compare-and-swap; startup never publishes it",
    },
  ],
  configuration: { DATABASE_URL: "Operator database connection; never included in command output" },
  usage: "bun v2/activate.ts <status|activate> <namespace> [generation] [--from <generation|none>]",
};

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { from: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help && !positionals.length && !values.from) {
    console.log(JSON.stringify(help));
    return;
  }
  const [command, namespace, generation] = positionals;
  if (
    values.help ||
    !namespace?.trim() ||
    !(
      (command === "status" && positionals.length === 2 && values.from === undefined) ||
      (command === "activate" && positionals.length === 3 && generation && values.from?.trim())
    )
  )
    throw new Error("release_invalid_usage");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("release_database_required");
  const database = createDatabase(url);
  try {
    await requireCurrentStorage(database);
    let result:
      | Awaited<ReturnType<typeof releaseStatus>>
      | Awaited<ReturnType<typeof activateRelease>>;
    if (command === "status") result = await releaseStatus(database, namespace);
    else {
      if (!generation || !values.from) throw new Error("release_invalid_usage");
      result = await activateRelease(database, {
        namespace,
        generation,
        expectedGeneration: values.from === "none" ? null : values.from,
      });
    }
    console.log(JSON.stringify({ ok: true, ...result }));
  } finally {
    await database.close();
  }
}

await main().catch((cause: unknown) => {
  const code =
    cause instanceof ReleaseActivationError
      ? cause.code
      : cause instanceof Error &&
          ["release_invalid_usage", "release_database_required"].includes(cause.message)
        ? cause.message
        : cause instanceof TypeError
          ? "release_invalid_usage"
          : "release_unavailable";
  console.error(
    JSON.stringify({
      ok: false,
      error: code,
      ...(cause instanceof ReleaseActivationError && { message: cause.message }),
      ...(code === "release_invalid_usage" && { usage: help.usage }),
    }),
  );
  process.exitCode = 1;
});
