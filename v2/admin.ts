import { bootstrapFromStdin } from "./identity/bootstrap";
import { createIdentityStore } from "./identity/index";
import { createDatabase } from "./storage/database";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const database = createDatabase(url);
try {
  const created = await bootstrapFromStdin(createIdentityStore(database.orm));
  console.log(created ? "Identity created" : "Identity already exists");
} catch {
  console.error("Unable to create identity; check input and database readiness");
  process.exitCode = 1;
} finally {
  await database.close();
}
