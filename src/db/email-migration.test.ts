import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("preserves legacy email collisions while preventing new ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fua-email-migration-"));
  const url = `file:${join(dir, "fixture.db")}`;
  const client = createClient({ url });
  try {
    const journal = JSON.parse(readFileSync("src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
    await client.execute("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)");
    for (const entry of journal.entries.slice(0, 3)) {
      const data = readFileSync(`src/db/baseline/${entry.tag}.sql`);
      const statements = data.toString().split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean);
      await client.batch(statements.map(sql => ({ sql, args: [] })));
      await client.execute({ sql: "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", args: [createHash("sha256").update(data).digest("hex"), entry.when] });
    }
    await client.execute("INSERT INTO users(name,email,password) VALUES ('First','Mixed@example.test','unused')");
    await client.execute("INSERT INTO users(name,email,password) VALUES ('Second','mixed@example.test','unused')");
    execFileSync("bun", ["run", "src/db/migrate.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, stdio: "ignore" });
    expect((await client.execute("SELECT count(*) AS n FROM users")).rows[0].n).toBe(2);
    await expect(client.execute("INSERT INTO users(name,email,password) VALUES ('Third','MIXED@example.test','unused')")).rejects.toThrow(/email_identity_conflict/);
    await expect(client.execute("UPDATE users SET email='MIXED@example.test' WHERE id=1")).rejects.toThrow(/email_identity_conflict/);
    await client.execute("UPDATE users SET name='Retained' WHERE id=1");
    await client.execute("UPDATE users SET email='unique@example.test' WHERE id=2");
    expect((await client.execute("SELECT email FROM users ORDER BY id")).rows.map(row => row.email)).toEqual(["Mixed@example.test", "unique@example.test"]);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
