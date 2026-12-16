import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("refuses to guess the owner of a legacy catalog and preserves its data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-pricing-migration-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 5)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      await client.batch(data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean).map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(name,email,password) VALUES ('Owner','owner@example.test','unused')");
    await client.execute("INSERT INTO laundry_categories(name,unit,unit_price) VALUES ('Legacy shirt','piece',100)");
    const result = spawnSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Legacy services have no owner");
    expect((await client.execute("SELECT name,unit_price FROM laundry_categories")).rows).toMatchObject([{ name: "Legacy shirt", unit_price: 100 }]);
    expect((await client.execute("SELECT count(*) AS n FROM __drizzle_migrations")).rows[0].n).toBe(5);
  } finally { client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);
