import { migrate } from "drizzle-orm/libsql/migrator";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import db from "./index";

// Only empty databases or an exact prefix of this known baseline journal may
// be upgraded. An unknown migration must never be silently skipped.
const journal = JSON.parse(await readFile("./src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
const expected = await Promise.all(journal.entries.map(async entry => ({ when: entry.when, hash: createHash("sha256").update(await readFile(`./src/db/baseline/${entry.tag}.sql`)).digest("hex") })));
const tables = await db.$client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
if (tables.rows.length) {
  const hasJournal = tables.rows.some(row => row.name === "__drizzle_migrations");
  const recorded = hasJournal ? await db.$client.execute("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at") : null;
  if (!recorded?.rows.length || recorded.rows.length > expected.length || recorded.rows.some((row, index) => row.hash !== expected[index].hash || Number(row.created_at) !== expected[index].when)) {
    throw new Error("Refusing to migrate an unknown database or migration history");
  }
  // Old services were global and carry no owner. Never guess an account when
  // migrating an existing catalog: stop for an explicit, reviewed mapping.
  const ownershipIndex = journal.entries.findIndex(entry => entry.tag.startsWith("0005_"));
  if (ownershipIndex >= 0 && recorded.rows.length <= ownershipIndex && tables.rows.some(row => row.name === "laundry_categories")) {
    const existing = await db.$client.execute("SELECT count(*) AS n FROM laundry_categories");
    if (Number(existing.rows[0]?.n) > 0) throw new Error("Legacy services have no owner. Back up the database and establish an explicit ownership mapping before this migration.");
  }
  const orderOwnershipIndex = journal.entries.findIndex(entry => entry.tag.startsWith("0007_"));
  if (orderOwnershipIndex >= 0 && recorded.rows.length <= orderOwnershipIndex && tables.rows.some(row => row.name === "orders")) {
    const existing = await db.$client.execute("SELECT count(*) AS n FROM orders");
    if (Number(existing.rows[0]?.n) > 0) throw new Error("Legacy orders have no owner. Back up the database and establish an explicit ownership mapping before this migration.");
  }
  const branchCatalogIndex = journal.entries.findIndex(entry => entry.tag.startsWith("0018_"));
  if (branchCatalogIndex >= 0 && recorded.rows.length <= branchCatalogIndex && recorded.rows.length > journal.entries.findIndex(entry => entry.tag.startsWith("0017_"))) {
    const conflicts = await db.$client.execute("SELECT branch_id FROM laundry_categories WHERE active=1 AND branch_id IS NOT NULL GROUP BY branch_id, lower(trim(name)) HAVING count(*)>1 LIMIT 1");
    if (conflicts.rows.length) throw new Error("Branch services contain duplicate active names. Resolve the duplicates before applying the branch catalog migration.");
  }
}
await migrate(db, { migrationsFolder: "./src/db/baseline" });
console.log("Known-baseline migrations applied");
