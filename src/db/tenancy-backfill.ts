import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import env from "@/env";
import { validatePhoneNumber } from "@/lib/utils";

// This tool is for a disposable copy only. It previews by default and refuses
// remote targets, unknown ownership, or changes to existing assignments.
const configSchema = z.object({
  actorLabel: z.string().trim().min(1).max(120),
  assignments: z.array(z.object({ userId: z.number().int().positive().safe(), branchId: z.number().int().positive().safe() }).strict()).min(1),
  appointments: z.array(z.object({ appointmentId: z.number().int().positive().safe(), branchId: z.number().int().positive().safe() }).strict()).default([]),
}).strict().superRefine((config, ctx) => {
  if (new Set(config.assignments.map(a => a.userId)).size !== config.assignments.length) ctx.addIssue({ code: "custom", message: "Each user must appear once." });
  if (new Set(config.appointments.map(a => a.appointmentId)).size !== config.appointments.length) ctx.addIssue({ code: "custom", message: "Each appointment must appear once." });
});

const args = process.argv.slice(2);
const filename = args.find(arg => !arg.startsWith("--"));
const apply = args.includes("--apply");
if (!filename || args.some(arg => arg.startsWith("--") && arg !== "--apply")) throw new Error("Usage: bun run src/db/tenancy-backfill.ts <mapping.json> [--apply]");
if (!env.DATABASE_URL.startsWith("file:/")) throw new Error("Use an absolute file URL for a local disposable database.");
const parsedUrl = new URL(env.DATABASE_URL);
if (parsedUrl.search || parsedUrl.hash || parsedUrl.hostname) throw new Error("Database file URLs must not contain a host, query or fragment.");
const requestedPath = fileURLToPath(parsedUrl);
const [dbPath, tempRoot] = await Promise.all([realpath(requestedPath), realpath(tmpdir())]);
const info = await stat(dbPath);
if (!info.isFile() || info.nlink !== 1) throw new Error("The disposable database must be an existing regular file without hard links.");
const tempRelative = relative(tempRoot, dbPath);
if (!tempRelative || tempRelative === ".." || tempRelative.startsWith(`../`) || isAbsolute(tempRelative)) throw new Error("The disposable database must be inside the system temporary directory.");
const input = configSchema.parse(JSON.parse(await readFile(filename, "utf8")));
const canonical = JSON.stringify({ actorLabel: input.actorLabel, assignments: [...input.assignments].sort((a, b) => a.userId - b.userId), appointments: [...input.appointments].sort((a,b) => a.appointmentId-b.appointmentId) });
const mappingDigest = createHash("sha256").update(canonical).digest("hex");
const mapping = new Map(input.assignments.map(row => [row.userId, row.branchId]));
let targetPath = dbPath;
let targetDirectory: string | null = null;
let succeeded = false;
if (apply) {
  // Always write a newly created SQLite-consistent backup, never the caller's
  // file. The source is opened read-only and the backup includes WAL content.
  targetDirectory = await mkdtemp(join(tempRoot, "fua-tenancy-mapped-"));
  targetPath = join(targetDirectory, "mapped.db");
  const program = "import pathlib,sqlite3,sys\nsrc=sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True)\ndst=sqlite3.connect(sys.argv[2])\nsrc.backup(dst)\ndst.close()\nsrc.close()";
  const backup = spawnSync("python3", ["-c", program, dbPath, targetPath], { encoding: "utf8", timeout: 60000 });
  if (backup.status !== 0) { await rm(targetDirectory, { recursive: true, force: true }); throw new Error(`Could not create a consistent disposable database copy: ${backup.error?.message ?? backup.stderr.slice(-500)}`); }
}
let client: ReturnType<typeof createClient> | undefined;
let tx: Awaited<ReturnType<ReturnType<typeof createClient>["transaction"]>> | undefined;

try {
  client = createClient({ url: pathToFileURL(targetPath).href });
  tx = await client.transaction(apply ? "write" : "read");
  const errors: string[] = [];
  const journal = JSON.parse(await readFile("./src/db/baseline/meta/_journal.json", "utf8")) as { entries: { tag: string; when: number }[] };
  if (!journal.entries.at(-1)?.tag.startsWith("0031_")) throw new Error("The expected tenancy baseline is not the latest migration.");
  const recorded = await tx.execute("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at");
  if (recorded.rows.length !== journal.entries.length) throw new Error("Database migration history is not the complete expected baseline.");
  for (let i = 0; i < journal.entries.length; i++) {
    const entry = journal.entries[i];
    const hash = createHash("sha256").update(await readFile(`./src/db/baseline/${entry.tag}.sql`)).digest("hex");
    if (recorded.rows[i].hash !== hash || Number(recorded.rows[i].created_at) !== entry.when) throw new Error("Database migration history does not match the expected baseline.");
  }
  for (const row of input.assignments) {
    const membership = await tx.execute({ sql: "SELECT b.id FROM branch_memberships m JOIN branches b ON b.id=m.branch_id JOIN organisations o ON o.id=b.organisation_id JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND b.id=? AND m.active=1 AND m.role='owner' AND b.active=1 AND o.active=1 AND u.active=1", args: [row.userId, row.branchId] });
    if (membership.rows.length !== 1) errors.push(`User ${row.userId} has no active owner membership in branch ${row.branchId}.`);
  }
  const tables = [
    { name: "orders", owner: "owner_id", key: "id" },
    { name: "laundry_categories", owner: "owner_id", key: "id" },
    { name: "payment_modes", owner: "user_id", key: "id" },
    { name: "payment_mode_setup", owner: "user_id", key: "user_id" },
    { name: "machines", owner: "owner_id", key: "id" },
    { name: "machine_loads", owner: "owner_id", key: "id" },
    { name: "schedule_forecasts", owner: "owner_id", key: "id" },
  ] as const;
  const prepared = new Map<string, { key: number; branch: number }[]>();
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await tx.execute(`SELECT ${table.key} AS resource_id, ${table.owner} AS owner_id, branch_id FROM ${table.name}`);
    counts[table.name] = result.rows.length;
    const rows: { key: number; branch: number }[] = [];
    for (const row of result.rows) {
      const owner = row.owner_id === null ? null : Number(row.owner_id);
      const branch = row.branch_id !== null ? Number(row.branch_id) : owner === null ? undefined : mapping.get(owner);
      if (!branch) { errors.push(`${table.name} has an unmapped or missing owner (record ${row.resource_id}).`); continue; }
      rows.push({ key: Number(row.resource_id), branch });
    }
    prepared.set(table.name, rows);
  }
  const appointmentRows = await tx.execute("SELECT a.id, a.owner_id, a.branch_id, o.owner_id AS order_owner, o.branch_id AS order_branch FROM appointments a LEFT JOIN orders o ON o.id=a.order_id");
  const appointmentMappings = new Map(input.appointments.map(a => [a.appointmentId,a.branchId]));
  const expectedAppointments = new Map<number, number>();
  counts.appointments = appointmentRows.rows.length;
  for (const row of appointmentRows.rows) {
    const id = Number(row.id), owner = Number(row.owner_id), target = appointmentMappings.get(id);
    if (row.branch_id !== null) {
      const existing = Number(row.branch_id);
      if (row.order_branch === null || Number(row.order_branch) !== existing || target !== undefined) errors.push(`Appointment ${id} has an inconsistent existing branch or unexpected mapping.`);
      expectedAppointments.set(id, existing);
      continue;
    }
    const orderBranch = row.order_branch === null ? mapping.get(Number(row.order_owner)) : Number(row.order_branch);
    if (!target || target !== orderBranch || row.order_owner === null || owner !== Number(row.order_owner)) errors.push(`Legacy appointments require explicit branch reconciliation (record ${id}).`);
    if (target) expectedAppointments.set(id, target);
    appointmentMappings.delete(id);
  }
  if (appointmentMappings.size) errors.push("Appointment mapping contains unknown records.");
  const [legacyTasks] = (await tx.execute("SELECT count(*) AS n FROM tasks")).rows;
  if (Number(legacyTasks.n) > 0) errors.push("The legacy tasks table has records with no owner; map them explicitly before migration.");
  const categories = await tx.execute("SELECT id, owner_id, branch_id, lower(trim(name)) AS normalized_name, active FROM laundry_categories");
  const catalog = new Map<string, number>();
  for (const row of categories.rows) {
    if (!Number(row.active)) continue;
    const branch = row.branch_id !== null ? Number(row.branch_id) : mapping.get(Number(row.owner_id));
    if (!branch) continue;
    const name = String(row.normalized_name);
    const k = `${branch}:${name}`;
    if (catalog.has(k)) errors.push(`Active service name collision in branch ${branch} (records ${catalog.get(k)} and ${row.id}).`);
    else catalog.set(k, Number(row.id));
  }
  const relationshipChecks = [
    { name: "order items and services", sql: "SELECT li.id, o.owner_id AS left_owner, o.branch_id AS left_branch, c.owner_id AS right_owner, c.branch_id AS right_branch FROM laundry_items li LEFT JOIN orders o ON o.id=li.order_id LEFT JOIN laundry_categories c ON c.id=li.laundry_category_id" },
    { name: "machine loads and machines", sql: "SELECT l.id, l.owner_id AS left_owner, l.branch_id AS left_branch, m.owner_id AS right_owner, m.branch_id AS right_branch FROM machine_loads l LEFT JOIN machines m ON m.id=l.machine_id" },
    { name: "load units and orders", sql: "SELECT lu.id, l.owner_id AS left_owner, l.branch_id AS left_branch, o.owner_id AS right_owner, o.branch_id AS right_branch FROM machine_load_units lu LEFT JOIN machine_loads l ON l.id=lu.load_id LEFT JOIN tracked_units u ON u.id=lu.unit_id LEFT JOIN laundry_items li ON li.id=u.laundry_item_id LEFT JOIN orders o ON o.id=li.order_id" },
    { name: "forecast entries and orders", sql: "SELECT f.id, sf.owner_id AS left_owner, sf.branch_id AS left_branch, o.owner_id AS right_owner, o.branch_id AS right_branch FROM schedule_forecast_orders f LEFT JOIN schedule_forecasts sf ON sf.id=f.forecast_id LEFT JOIN orders o ON o.id=f.order_id" },
    { name: "scan expected and scanned units", sql: "SELECT s.id, expected.owner_id AS left_owner, expected.branch_id AS left_branch, actual.owner_id AS right_owner, actual.branch_id AS right_branch FROM unit_scans s LEFT JOIN orders expected ON expected.id=s.expected_order_id LEFT JOIN tracked_units u ON u.id=s.scanned_unit_id LEFT JOIN laundry_items li ON li.id=u.laundry_item_id LEFT JOIN orders actual ON actual.id=li.order_id WHERE s.scanned_unit_id IS NOT NULL" },
  ];
  for (const check of relationshipChecks) {
    const result = await tx.execute(check.sql);
    for (const row of result.rows) {
      const left = row.left_branch !== null ? Number(row.left_branch) : row.left_owner === null ? undefined : mapping.get(Number(row.left_owner));
      const right = row.right_branch !== null ? Number(row.right_branch) : row.right_owner === null ? undefined : mapping.get(Number(row.right_owner));
      if (!left || !right || left !== right) errors.push(`${check.name} have an orphan or cross-branch relation (record ${row.id}).`);
    }
  }
  const internalChecks = [
    { name: "scan label and unit", sql: "SELECT s.id FROM unit_scans s LEFT JOIN unit_labels l ON l.id=s.scanned_label_id WHERE s.scanned_label_id IS NOT NULL AND (l.id IS NULL OR s.scanned_unit_id IS NULL OR l.tracked_unit_id<>s.scanned_unit_id)" },
    { name: "quality failure and task", sql: "SELECT t.id FROM unit_rework_tasks t LEFT JOIN unit_quality_events e ON e.id=t.failure_event_id WHERE e.id IS NULL OR e.unit_id<>t.unit_id OR e.kind<>'fail'" },
    { name: "rework completion and task", sql: "SELECT t.id FROM unit_rework_tasks t LEFT JOIN unit_quality_events e ON e.id=t.completion_event_id WHERE t.completion_event_id IS NOT NULL AND (e.id IS NULL OR e.unit_id<>t.unit_id OR e.kind<>'work_completed')" },
    { name: "rework and load unit", sql: "SELECT l.id FROM machine_load_units l LEFT JOIN unit_rework_tasks t ON t.id=l.rework_task_id WHERE l.rework_task_id IS NOT NULL AND (t.id IS NULL OR t.unit_id<>l.unit_id)" },
    { name: "customer update and log", sql: "SELECT u.id FROM customer_tracking_updates u LEFT JOIN logs l ON l.id=u.source_log_id WHERE u.source_log_id IS NOT NULL AND (l.id IS NULL OR l.order_id<>u.order_id)" },
    { name: "customer update and message", sql: "SELECT u.id FROM customer_tracking_updates u LEFT JOIN messages m ON m.id=u.message_id WHERE u.message_id IS NOT NULL AND (m.id IS NULL OR m.order_id<>u.order_id)" },
    { name: "customer update and forecast", sql: "SELECT u.id FROM customer_tracking_updates u LEFT JOIN schedule_forecast_orders f ON f.id=u.forecast_order_id WHERE u.forecast_order_id IS NOT NULL AND (f.id IS NULL OR f.order_id<>u.order_id)" },
  ];
  for (const check of internalChecks) {
    const result = await tx.execute(check.sql);
    if (result.rows.length) errors.push(`${check.name} has ${result.rows.length} inconsistent relationships.`);
  }
  // Historical public media cannot become private through a database mapping.
  // Refuse the entire copy until a verified private-media migration exists.
  const media = (await tx.execute("SELECT (SELECT count(*) FROM images) + (SELECT count(*) FROM unit_quality_events WHERE photo_url IS NOT NULL OR photo_public_id IS NOT NULL) + (SELECT count(*) FROM messages WHERE CASE WHEN json_valid(payload)=0 THEN 1 WHEN json_extract(payload,'$.kind')='image' THEN 1 ELSE 0 END) AS n")).rows[0];
  if (Number(media.n)) errors.push(`Public historical media requires verified private migration (${media.n} records).`);
  const sending = (await tx.execute("SELECT count(*) AS n FROM messages WHERE status='sending'")).rows[0];
  if (Number(sending.n)) errors.push(`Legacy notifications are in flight (${sending.n} records); resolve their outcomes before mapping.`);
  // Branch image intents are never migrated or replayed by this tool. Resolve
  // pending or in-flight sends before applying a mapping to a disposable copy.
  const imageIntents = await tx.execute("SELECT id FROM branch_image_outbox WHERE status IN ('pending','sending')");
  if (imageIntents.rows.length) errors.push(`Branch image intents require reconciliation (${imageIntents.rows.length} records).`);
  const imageRecipients = await tx.execute("SELECT id,recipient FROM branch_image_outbox");
  for (const row of imageRecipients.rows) { const value=String(row.recipient); const phone=validatePhoneNumber(value); if (phone.status!=="ok" || phone.phone!==value) errors.push(`Branch image intent has a noncanonical recipient (record ${row.id}).`); }
  const scopedChecks = [
    {name: "branch image intents", sql: "SELECT n.id FROM branch_image_outbox n LEFT JOIN orders o ON o.id=n.order_id LEFT JOIN private_media p ON p.id=n.media_id LEFT JOIN images i ON i.id=p.image_id LEFT JOIN branches b ON b.id=n.branch_id LEFT JOIN users u ON u.id=n.actor_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>n.branch_id OR p.id IS NULL OR i.id IS NULL OR i.order_id<>n.order_id OR b.id IS NULL OR u.id IS NULL"},
    {name: "branch customer settings", sql: "SELECT s.order_id AS id FROM branch_customer_settings s LEFT JOIN orders o ON o.id=s.order_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id"},
    {name: "branch consent", sql: "SELECT s.id FROM branch_customer_consent_events s LEFT JOIN orders o ON o.id=s.order_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id"},
    {name: "branch notifications", sql: "SELECT s.id FROM branch_customer_notifications s LEFT JOIN orders o ON o.id=s.order_id LEFT JOIN customer_tracking_updates u ON u.id=s.update_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id OR u.id IS NULL OR u.order_id<>s.order_id"},
    {name: "branch forecast fingerprints", sql: "SELECT s.forecast_id AS id FROM branch_forecast_fingerprints s LEFT JOIN schedule_forecasts f ON f.id=s.forecast_id WHERE f.id IS NULL OR f.branch_id IS NULL OR f.branch_id<>s.branch_id"},
  ];
  for (const check of scopedChecks) if ((await tx.execute(check.sql)).rows.length) errors.push(`${check.name} have inconsistent branch relationships.`);
  // Hash keyed records internally, including exact payment assignments, labels,
  // tokens and unknown outcomes. Only the documented quarantine deltas differ.
  // Digests are not exported: they can include sensitive, low-entropy fields.
  const integrity = async (expectedQuarantine: boolean) => {
    const digests: Record<string, string> = {};
    for (const table of ["orders", "appointments", "branch_image_outbox", "laundry_items", "payments", "tracked_units", "unit_labels", "customer_tracking_settings", "customer_tracking_updates", "messages"]) {
      const rows = (await tx!.execute(`SELECT * FROM ${table} ORDER BY ${table === "customer_tracking_settings" ? "order_id" : "id"}`)).rows.map(raw => {
        const row = { ...raw } as Record<string, unknown>;
        if (table === "orders" || table === "appointments") delete row.branch_id;
        if (expectedQuarantine && table === "messages" && row.status === "pending") row.status = "canceled";
        if (expectedQuarantine && table === "customer_tracking_settings") { row.link_active = 0; row.notifications_enabled = 0; }
        return row;
      });
      digests[table] = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    }
    return digests;
  };
  const expectedIntegrity = await integrity(true);
  const before = (await tx.execute("SELECT count(*) AS n, coalesce(sum(total_amount),0) AS total, coalesce(sum(payment_amount),0) AS payable FROM orders")).rows[0];
  const paid = (await tx.execute("SELECT count(*) AS n, coalesce(sum(amount),0) AS total FROM payments")).rows[0];
  const fk = await tx.execute("PRAGMA foreign_key_check");
  if (fk.rows.length) errors.push(`Foreign key check found ${fk.rows.length} violations.`);
  if (errors.length) throw new Error(`Mapping refused:\n${errors.slice(0, 30).join("\n")}${errors.length > 30 ? `\n...and ${errors.length - 30} more.` : ""}`);
  if (apply) {
    for (const table of tables) for (const row of prepared.get(table.name)!) {
      await tx.execute({ sql: `UPDATE ${table.name} SET branch_id=? WHERE ${table.key}=? AND branch_id IS NULL`, args: [row.branch, row.key] });
    }
    for (const row of input.appointments) await tx.execute({ sql: "UPDATE appointments SET branch_id=? WHERE id=? AND branch_id IS NULL", args: [row.branchId,row.appointmentId] });
    const appointmentReadback = await tx.execute("SELECT id,branch_id FROM appointments");
    if (appointmentReadback.rows.length !== expectedAppointments.size || appointmentReadback.rows.some(row => expectedAppointments.get(Number(row.id)) !== Number(row.branch_id))) throw new Error("Appointment assignment readback failed; transaction rolled back.");
    // Legacy bearer links and queued notifications are never carried into a
    // branch. Unknown outcomes remain unknown and are never retried here.
    await tx.execute("UPDATE messages SET status='canceled' WHERE status='pending' AND order_id IN (SELECT id FROM orders WHERE branch_id IS NOT NULL)");
    await tx.execute("UPDATE customer_tracking_settings SET link_active=0, notifications_enabled=0 WHERE order_id IN (SELECT id FROM orders WHERE branch_id IS NOT NULL)");
    for (const table of tables) {
      const rows = await tx.execute(`SELECT ${table.key} AS resource_id, branch_id FROM ${table.name}`);
      const expected = new Map(prepared.get(table.name)!.map(row => [row.key, row.branch]));
      if (rows.rows.length !== expected.size || rows.rows.some(row => expected.get(Number(row.resource_id)) !== Number(row.branch_id))) throw new Error(`Assignment readback failed for ${table.name}; transaction rolled back.`);
    }
    if (JSON.stringify(expectedIntegrity) !== JSON.stringify(await integrity(false))) throw new Error("Keyed record reconciliation failed; transaction rolled back.");
    const after = (await tx.execute("SELECT count(*) AS n, coalesce(sum(total_amount),0) AS total, coalesce(sum(payment_amount),0) AS payable FROM orders")).rows[0];
    const afterPaid = (await tx.execute("SELECT count(*) AS n, coalesce(sum(amount),0) AS total FROM payments")).rows[0];
    if (JSON.stringify(before) !== JSON.stringify(after) || JSON.stringify(paid) !== JSON.stringify(afterPaid) || (await tx.execute("PRAGMA foreign_key_check")).rows.length) throw new Error("Reconciliation failed; transaction rolled back.");
    await tx.execute({ sql: "INSERT INTO tenancy_migration_runs(mapping_digest,actor_label,summary,created_at) VALUES (?,?,?,?)", args: [mappingDigest, input.actorLabel, JSON.stringify({ counts, orders: before, payments: paid }), Math.floor(Date.now() / 1000)] });
    await tx.commit();
  } else await tx.rollback();
  succeeded = true;
  console.log(JSON.stringify({ mode: apply ? "applied to new disposable copy" : "preview", ...(apply ? { mappedDatabase: targetPath } : {}), mappingDigest, counts, orders: before, payments: paid, branchScopedOperationsAvailable: false }, null, 2));
} catch (error) {
  try { await tx?.rollback(); } catch { /* Already rolled back or committed. */ }
  throw error;
} finally { client?.close(); if (!succeeded && targetDirectory) await rm(targetDirectory, { recursive: true, force: true }); }
