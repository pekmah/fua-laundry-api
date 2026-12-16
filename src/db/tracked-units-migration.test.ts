import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("adds tracked units to a known existing database and enforces item capacity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-tracked-units-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 8)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      await client.batch(data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean).map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(id,name,email,password) VALUES (1,'Owner','tracked-migration@example.test','unused')");
    await client.execute("INSERT INTO laundry_categories(id,owner_id,name,unit,unit_price) VALUES (1,1,'Service','piece',100)");
    await client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,1,'Customer','254700000000',100,100,'TRACK-MIGRATION','migration-token')");
    await client.execute("INSERT INTO laundry_items(id,laundry_category_id,order_id,quantity) VALUES (1,1,1,1)");

    const result = spawnSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect((await client.execute("SELECT count(*) AS n FROM __drizzle_migrations")).rows[0].n).toBe(journal.entries.length);
    expect((await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unit_scans'")).rows).toHaveLength(1);
    await client.execute("INSERT INTO tracked_units(laundry_item_id,kind,covered_quantity,created_at) VALUES (1,'garment',1,1)");
    await expect(client.execute("INSERT INTO tracked_units(laundry_item_id,kind,covered_quantity,created_at) VALUES (1,'bag',1,1)")).rejects.toThrow("tracked unit quantity exceeds order item");
    await client.execute("INSERT INTO unit_labels(tracked_unit_id,code,reason,issued_at) VALUES (1,'TEST-CODE','initial',1)");
    await expect(client.execute("INSERT INTO unit_labels(tracked_unit_id,code,reason,issued_at) VALUES (1,'OTHER-CODE','initial',1)")).rejects.toThrow();
  } finally { client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

it("upgrades existing scans without losing their exception history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-packing-upgrade-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 10)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      await client.batch(data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean).map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(id,name,email,password) VALUES (1,'Owner','scan-upgrade@example.test','unused')");
    await client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,1,'Customer','254700000000',100,100,'SCAN-UPGRADE','scan-upgrade-token')");
    await client.execute("INSERT INTO unit_scans(id,expected_order_id,checkpoint,result,scanned_by,scanned_at) VALUES (1,1,'packing','foreign_order',1,1)");
    const result = spawnSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect((await client.execute("SELECT result, detail FROM unit_scans WHERE id = 1")).rows).toMatchObject([{ result: "foreign_order", detail: null }]);
    await client.execute("INSERT INTO scan_resolutions(scan_id,reason,resolved_by,resolved_at) VALUES (1,'Moved to correct order',1,2)");
    await expect(client.execute("INSERT INTO scan_resolutions(scan_id,reason,resolved_by,resolved_at) VALUES (1,'Second resolution',1,3)")).rejects.toThrow();
  } finally { client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

it("adds quality records without inventing inspections for existing units", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-quality-upgrade-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 11)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      await client.batch(data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean).map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(id,name,email,password) VALUES (1,'Owner','quality-upgrade@example.test','unused')");
    await client.execute("INSERT INTO laundry_categories(id,owner_id,name,unit,unit_price) VALUES (1,1,'Service','piece',100)");
    await client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,1,'Customer','254700000000',100,100,'QUALITY-UPGRADE','quality-upgrade-token')");
    await client.execute("INSERT INTO laundry_items(id,laundry_category_id,order_id,quantity) VALUES (1,1,1,1)");
    await client.execute("INSERT INTO tracked_units(id,laundry_item_id,kind,covered_quantity,state,created_at) VALUES (1,1,'garment',1,'packed',1)");
    const result = spawnSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect((await client.execute("SELECT state FROM tracked_units WHERE id = 1")).rows).toMatchObject([{ state: "packed" }]);
    expect((await client.execute("SELECT count(*) AS n FROM unit_quality_events")).rows[0].n).toBe(0);
    expect((await client.execute("SELECT count(*) AS n FROM __drizzle_migrations")).rows[0].n).toBe(journal.entries.length);
  } finally { client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

it("adds tracking controls without changing old links or outbox states", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-tracking-upgrade-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 16)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      await client.batch(data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean).map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(id,name,email,password) VALUES (1,'Owner','tracking-upgrade@example.test','unused')");
    await client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,1,'Customer','254700000000',100,100,'TRACK-UPGRADE','old-token')");
    await client.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES (1,1,'254700000000','unknown','order_created','{}')");
    const result = spawnSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect((await client.execute("SELECT tracking_token FROM orders WHERE id = 1")).rows).toMatchObject([{ tracking_token: "old-token" }]);
    expect((await client.execute("SELECT status FROM messages WHERE id = 1")).rows).toMatchObject([{ status: "unknown" }]);
    expect((await client.execute("SELECT count(*) AS n FROM customer_tracking_settings")).rows[0].n).toBe(0);
  } finally { client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);
