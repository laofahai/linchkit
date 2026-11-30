import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: [
    "./storage/schema.ts",
    "./identity/schema.ts",
    "./background/schema.ts",
    "./releases/schema.ts",
  ],
  out: "./storage/migrations",
});
