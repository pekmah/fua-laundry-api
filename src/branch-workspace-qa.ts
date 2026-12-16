// Explicitly isolated, loopback-only device fixture. This is not imported by
// the normal server and must never be pointed at an existing database.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv[2] !== "--local-fixture") throw new Error("This fixture requires --local-fixture and always creates a fresh temporary database.");
const requestedPort = Number(process.env.BRANCH_QA_PORT ?? "18991");
if (!Number.isSafeInteger(requestedPort) || requestedPort < 1024 || requestedPort > 65535) throw new Error("Invalid local fixture port.");
const controlKey = process.env.BRANCH_QA_CONTROL;
if (controlKey && controlKey.length < 32) throw new Error("Fixture fault control must be at least 32 characters.");
const directory = mkdtempSync(join(tmpdir(), "laundrio-branch-qa-"));
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL = pathToFileURL(join(directory, "fixture.db")).href;
process.env.AUTH_SECRET = randomBytes(32).toString("hex");
for (const key of ["DATABASE_AUTH_TOKEN", "OPENWA_BASE_URL", "OPENWA_SESSION_ID", "OPENWA_API_KEY", "TRACKING_BASE_URL", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "FUA_PANEL_RATE_LIMIT_SECRET"]) delete process.env[key];

try {
  execFileSync("bun", ["run", "src/db/migrate.ts"], { stdio: "ignore", env: process.env });
  const [{ default: db }, { users }, { organisations, branches, branchMemberships }, { laundryCategories }, { order, laundryItem }, { trackedUnits, qualityEvents }, { customerTracking }, { hashSync, genSaltSync }, { Hono }, { serve }, { default: app }, { default: branchOperations }, { default: parsedEnv }, { authMiddleware }, { default: inviteRegistration }, { createInvitationChallengeRouter }, { default: branchPublicTracking }, { dispatchBranchNotification }] = await Promise.all([
    import("@/db"), import("@/db/schema/auth"), import("@/db/schema/tenancy"), import("@/db/schema/laundry-categories"), import("@/db/schema/order"), import("@/db/schema/tracked-units"), import("@/db/schema/customer-tracking"), import("bcrypt-ts"), import("hono"), import("@hono/node-server"), import("@/app"), import("@/routes/branch-operations/branch-operations.index"), import("@/env"), import("@/middlewares/auth"), import("@/routes/branch-operations/branch-invitation-registration"), import("@/routes/branch-operations/branch-invitation-challenge"), import("@/routes/branch-operations/branch-public-tracking"), import("@/routes/branch-operations/branch-notifications"),
  ]);
  if ([parsedEnv.OPENWA_BASE_URL, parsedEnv.OPENWA_SESSION_ID, parsedEnv.OPENWA_API_KEY, parsedEnv.TRACKING_BASE_URL, parsedEnv.SMTP_HOST, parsedEnv.SMTP_PORT, parsedEnv.SMTP_USER, parsedEnv.SMTP_PASSWORD, parsedEnv.SMTP_FROM, parsedEnv.DATABASE_AUTH_TOKEN].some(Boolean)) throw new Error("The local fixture refuses external integrations or database tokens.");
  await db.insert(users).values([{ id: 1, name: "Demo owner", email: "owner@laundrio.test", password: hashSync("DemoPass123!", genSaltSync(10)) }, { id: 2, name: "Other owner", email: "other@laundrio.test", password: hashSync("DemoPass123!", genSaltSync(10)) }]);
  await db.insert(organisations).values([{ id: 1, name: "Laundrio Demo" }, { id: 2, name: "Other Laundry" }]);
  await db.insert(branches).values([{ id: 1, organisationId: 1, name: "Central" }, { id: 2, organisationId: 1, name: "West" }, { id: 3, organisationId: 2, name: "Main" }]);
  await db.insert(branchMemberships).values([{ userId: 1, branchId: 1, role: "owner" }, { userId: 1, branchId: 2, role: "owner" }, { userId: 2, branchId: 3, role: "owner" }]);
  await db.insert(laundryCategories).values([
    { branchId: 1, name: "Wash and fold", unit: "piece", unitPrice: 100 },
    { branchId: 1, name: "Ironing", unit: "piece", unitPrice: 50 },
    { branchId: 2, name: "West wash", unit: "piece", unitPrice: 200 },
    { branchId: 3, name: "Other laundry", unit: "piece", unitPrice: 300 },
  ]);
  // A synthetic packed and inspected order lets the device exercise the
  // status gates without pretending branch scanning is already implemented.
  const [sample] = await db.insert(order).values({ branchId: 1, customerName: "Demo customer", customerPhone: "254700000000", totalAmount: 100, paymentAmount: 80, status: "created", orderNumber: "LND100001" }).returning();
  const [sampleItem] = await db.insert(laundryItem).values({ orderId: sample.id, laundryCategoryId: 1, quantity: 1, serviceName: "Wash and fold", serviceUnit: "piece", unitPrice: 100 }).returning();
  const [sampleUnit] = await db.insert(trackedUnits).values({ laundryItemId: sampleItem.id, kind: "garment", coveredQuantity: 1, state: "packed" }).returning();
  await db.insert(qualityEvents).values({ unitId: sampleUnit.id, kind: "pass", recordedBy: 1 });
  await db.insert(customerTracking).values({ orderId: sample.id, linkActive: false, notificationsEnabled: false });
  const fixture = new Hono();
  const syntheticMailbox = new Map<string, string>();
  fixture.post("/__fixture/mail-code", async c => {
    if (!controlKey || c.req.header("X-Fixture-Control") !== controlKey) return c.text("Not found", 404);
    const body = await c.req.json().catch(() => null) as { email?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email.endsWith(".test")) return c.text("Not found", 404);
    c.header("Cache-Control", "no-store");
    const code = syntheticMailbox.get(email); return code ? c.json({ code }) : c.text("Not found", 404);
  });
  fixture.post("/__fixture/branch-dispatch", async c => {
    if (!controlKey || c.req.header("X-Fixture-Control") !== controlKey) return c.text("Not found", 404);
    const body = await c.req.json().catch(() => null) as { id?: unknown } | null;
    if (typeof body?.id !== 'number' || !Number.isSafeInteger(body.id) || body.id < 1) return c.text("Invalid notification", 400);
    return c.json(await dispatchBranchNotification(body.id, {send:async()=> 'accepted'}));
  });
  let loseNext: "order" | "service_create" | "payment" | "order_status" | null = null;
  // Optional, authenticated local fault injection exercises a committed write
  // whose response is lost; this endpoint exists only in the fixture server.
  fixture.post("/__fixture/lose-next", async c => {
    if (!controlKey || c.req.header("X-Fixture-Control") !== controlKey) return c.text("Not found", 404);
    const body = await c.req.json().catch(() => null) as { kind?: unknown } | null;
    if (body?.kind !== "order" && body?.kind !== "service_create" && body?.kind !== "payment" && body?.kind !== "order_status") return c.text("Invalid fault", 400);
    loseNext = body.kind;
    return c.body(null, 204);
  });
  fixture.use("*", async (c, next) => { c.set("branchOrderPilotAvailable", true); c.set("privateMediaPilotAvailable" as never, true as never); await next(); });
  // In-memory private-media store: fixture only, never connected to Cloudflare.
  const [{createPrivateMediaRouter},{createPrivateUploadRouter}]=await Promise.all([import('@/routes/private-media/private-media'),import('@/routes/private-media/private-upload')]);
  const media=new Map<string,Uint8Array>();
  const store={putNew:async(key:string,data:Uint8Array)=>{if(media.has(key))throw new Error('Already exists');media.set(key,new Uint8Array(data))},get:async(key:string)=>media.get(key)??null,delete:async(key:string)=>{media.delete(key)}};
  fixture.use('/private-media/*',authMiddleware);
  fixture.route('/',createPrivateUploadRouter(store));fixture.route('/',createPrivateMediaRouter(store));
  fixture.use("/branches/*", authMiddleware);
  fixture.use("/branches/*", async (c, next) => {
    await next();
    const matches = c.req.method === "POST" && ((loseNext === "order" && /^\/branches\/\d+\/orders$/.test(c.req.path)) || (loseNext === "service_create" && /^\/branches\/\d+\/services$/.test(c.req.path)) || (loseNext === "payment" && /^\/branches\/\d+\/orders\/\d+\/payments$/.test(c.req.path)) || (loseNext === "order_status" && /^\/branches\/\d+\/orders\/\d+\/status$/.test(c.req.path)));
    if (matches && (c.res.status === 201 || c.res.status === 200)) { loseNext = null; c.res = c.text("Response interrupted by local fixture", 503); }
  });
  // Fixture-only signup requires a valid invitation; generic development
  // signup is disabled here even though NODE_ENV is test.
  fixture.use("*", async (c, next) => {
    const route = new URL(c.req.url).pathname.replace(/\/+$/, "") || "/";
    if (route === "/auth/signup") return c.json({ message: "Registration is closed." }, 403);
    await next();
  });
  fixture.route("/", createInvitationChallengeRouter({ send: async ({ to, code }) => { if (!to.endsWith(".test")) throw new Error("Fixture mailbox only accepts synthetic addresses."); syntheticMailbox.set(to, code); } }, { allowEmail: email => email.endsWith(".test") }));
  fixture.route("/", inviteRegistration);
  fixture.route("/", branchPublicTracking);
  fixture.use("/branch-invitations/accept", authMiddleware);
  fixture.use("/branch-invitations/resolve", authMiddleware);
  fixture.route("/", app);
  fixture.route("/", branchOperations);
  const server = serve({ fetch: fixture.fetch, hostname: "127.0.0.1", port: requestedPort });
  console.log(`Isolated branch fixture listening on 127.0.0.1:${requestedPort}`);
  const cleanup = () => server.close(() => { db.$client.close(); rmSync(directory, { recursive: true, force: true }); process.exit(0); });
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
} catch (error) {
  rmSync(directory, { recursive: true, force: true });
  throw error;
}
