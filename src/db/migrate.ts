import { migrate } from "drizzle-orm/libsql/migrator";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import db from "./index";

// This baseline is for an empty database only; it is not an upgrade path for
// an existing installation using the historical migration journal.
const journal = JSON.parse(await readFile("./src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string }[] };
const baseline = await readFile(`./src/db/baseline/${journal.entries[0].tag}.sql`);
const baselineHash = createHash("sha256").update(baseline).digest("hex");
const tables = await db.$client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
if (tables.rows.length) {
  const hasJournal = tables.rows.some(row => row.name === "__drizzle_migrations");
  const recorded = hasJournal ? await db.$client.execute({ sql: "SELECT hash FROM __drizzle_migrations WHERE hash = ?", args: [baselineHash] }) : null;
  if (!recorded?.rows.length) throw new Error("Refusing to apply the fresh baseline to an existing database");
}
await migrate(db, { migrationsFolder: "./src/db/baseline" });
console.log("Fresh database baseline applied");
