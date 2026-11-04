import { defineConfig } from "drizzle-kit";

// Fresh databases only. Existing installations need a separately reviewed migration.
export default defineConfig({
  schema: "./src/db/schema",
  out: "./src/db/baseline",
  dialect: "sqlite",
});
