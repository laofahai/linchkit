import { parseArgs } from "node:util";
import { createDatabase } from "../storage/database";
import { requireCurrentStorage } from "../storage/readiness";
import { listFailedDeliveries, MAX_DELIVERY_PAGE_SIZE, replayFailedDelivery } from "./operations";

const usage = `Usage:
  bun --no-env-file v2/events/admin.ts list-failed --scope <scope> --namespace <namespace> [--limit <1-${MAX_DELIVERY_PAGE_SIZE}>] [--after <uuid>]
  bun --no-env-file v2/events/admin.ts replay --scope <scope> --namespace <namespace> --delivery-id <uuid> --attempts <number>`;

class AdminError extends Error {}

function isDeliveryId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 36 &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  );
}

function readCount(value: unknown, option: string, { min, max }: { min: number; max: number }) {
  const count = Number(value);
  if (typeof value !== "string" || !value || /\D/.test(value) || count < min || count > max) {
    throw new AdminError(`${option} must be a whole number between ${min} and ${max}`);
  }
  return count;
}

function readCommand([operation, ...flags]: string[]) {
  if (operation !== "list-failed" && operation !== "replay") throw new AdminError(usage);
  const { values, tokens } = parseArgs({
    args: flags,
    tokens: true,
    options: {
      scope: { type: "string" },
      namespace: { type: "string" },
      "delivery-id": { type: "string" },
      attempts: { type: "string" },
      limit: { type: "string" },
      after: { type: "string" },
    },
  });
  const names = tokens.filter((token) => token.kind === "option").map((token) => token.name);
  if (new Set(names).size !== names.length) throw new AdminError("Supply each option once");
  const { scope, namespace } = values;
  if (!scope?.trim()) throw new AdminError("--scope is required");
  if (!namespace?.trim()) throw new AdminError("--namespace is required");
  if (operation === "list-failed") {
    if (values["delivery-id"] !== undefined || values.attempts !== undefined)
      throw new AdminError(usage);
    const after = values.after;
    if (after !== undefined && !isDeliveryId(after)) throw new AdminError("--after must be a UUID");
    const limit =
      values.limit === undefined
        ? 50
        : readCount(values.limit, "--limit", { min: 1, max: MAX_DELIVERY_PAGE_SIZE });
    return { operation, scope, namespace, limit, after } as const;
  }
  if (values.limit !== undefined || values.after !== undefined) throw new AdminError(usage);
  const deliveryId = values["delivery-id"];
  if (!isDeliveryId(deliveryId)) throw new AdminError("--delivery-id must be a UUID");
  const attempts = readCount(values.attempts, "--attempts", { min: 0, max: 2_147_483_646 });
  return { operation, scope, namespace, deliveryId, attempts } as const;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const command = readCommand(args);
  if (
    !process.execArgv.includes("--no-env-file") ||
    process.execArgv.some((arg) => arg === "--env-file" || arg.startsWith("--env-file="))
  ) {
    throw new AdminError("Run with --no-env-file and supply DATABASE_URL in the environment");
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new AdminError("DATABASE_URL is required");
  const database = createDatabase(url);
  try {
    await requireCurrentStorage(database);
    const result =
      command.operation === "list-failed"
        ? await listFailedDeliveries(database.client, command)
        : await replayFailedDelivery(database.client, command);
    if (result === null) {
      throw new AdminError(
        "No failed delivery matches the specified scope, namespace, ID and attempts",
      );
    }
    console.log(JSON.stringify(result));
  } finally {
    await database.close();
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    const message =
      error instanceof AdminError
        ? error.message
        : error instanceof Error &&
            "code" in error &&
            typeof error.code === "string" &&
            error.code.startsWith("ERR_PARSE_ARGS_")
          ? usage
          : "Event administration failed. Check the database connection and v2 migrations.";
    console.error(message);
    process.exitCode = 1;
  });
}
