// tsup.config.ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"], // Your Hono application's entry point
  format: ["esm", "cjs"], // Output formats (e.g., ES Modules and CommonJS)
  dts: true, // Generate declaration files
  clean: true, // Clean the dist directory before building
  // external: ['hono'], // If you want to externalize Hono and not bundle it
});
