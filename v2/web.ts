import { webHandler } from "./adapters/http";
import { runtime } from "./demo";

const databaseUrl = process.env.DATABASE_URL;
const hostname = process.env.BIND_HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3182);
if (!databaseUrl && !["127.0.0.1", "localhost", "::1"].includes(hostname)) {
  throw new Error("DATABASE_URL is required when binding outside loopback");
}

if (!databaseUrl) {
  const preview = Bun.serve({ hostname, port, fetch: webHandler(runtime) });
  console.log(String(preview.url));
} else {
  const { startHosted } = await import("./server");
  await startHosted({ databaseUrl, hostname, port });
}
