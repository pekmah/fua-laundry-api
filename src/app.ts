import configureOpenAPI from "@/lib/configure-open-api";
import createApp from "@/lib/create-app";
import auth from "@/routes/auth/auth.index";
import index from "@/routes/index.route";
import laundryCategories from "@/routes/laundry/categories/categories.index";
import orders, { publicOrderRoutes } from "@/routes/laundry/orders/orders.index";
import users from "@/routes/users/users.index";
import admin from "@/routes/admin/admin.index";
import operations from "@/routes/operations/operations.index";
import paymentModes from "@/routes/payment-modes/payment-modes.index";
import trackedUnits from "@/routes/tracked-units/tracked-units.index";
import unitQuality from "@/routes/tracked-units/quality.index";
import appointments from "@/routes/appointments/appointments.index";
import scheduling from "@/routes/scheduling/scheduling.index";
import customerTracking from "@/routes/customer-tracking/customer-tracking.index";
import organisations from "@/routes/organisations/organisations.index";
import env from "@/env";
import { createR2UploadStore } from "@/routes/private-media/r2-store";
import { mountPrivateMedia } from "@/routes/private-media/private-runtime";
import branchOperations from "@/routes/branch-operations/branch-operations.index";
import { legacyWriteGate } from "@/routes/branch-operations/legacy-write-gate";

import { authMiddleware } from "./middlewares/auth";
import { rateLimiter } from "hono-rate-limiter";
import { loginClientIP } from "./middlewares/login-client-ip";
import { normalizeEmail } from "./lib/email-identity";
import type { AppBindings } from "./lib/types";

const app = createApp();

configureOpenAPI(app);

app.get("/health", c => c.json({ status: "ok" }));

// The public edge must overwrite X-Real-IP, and the API must remain private
// behind it. This in-memory limit assumes one API instance.
const loginIPLimiter = rateLimiter<AppBindings>({ windowMs: 15 * 60 * 1000, limit: 60, keyGenerator: c => c.get("loginClientIP"), standardHeaders: "draft-7" });
const loginAccountLimiter = rateLimiter<AppBindings>({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: async (c) => {
  const body = await c.req.json().catch(() => null) as { email?: unknown } | null;
  return typeof body?.email === "string" ? normalizeEmail(body.email).slice(0, 254) : "invalid";
}, standardHeaders: "draft-7" });
const signupLimiter = rateLimiter<AppBindings>({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: c => c.req.header("X-Real-IP") ?? "unknown", standardHeaders: "draft-7" });
const changePasswordLimiter = rateLimiter<AppBindings>({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: c => String((c.get("user") as unknown as { id: number }).id), standardHeaders: "draft-7" });
app.use("/auth/login", loginClientIP, loginIPLimiter, loginAccountLimiter);
app.use("/auth/signup", signupLimiter);

app.route("/", auth);

const protectedRoutes = [
  index,
  users,
  laundryCategories,
  orders,
  admin,
  operations,
  paymentModes,
  trackedUnits,
  unitQuality,
  scheduling,
  appointments,
  customerTracking,
  organisations,
] as const;

// public routes
const publicRoutes = [
  publicOrderRoutes,
];

publicRoutes.forEach((route) => {
  app.route("/public", route);
});

if (env.BRANCH_OPERATIONS_ENABLED !== "true") {
  app.use("/branches/*", async (c, next) => {
    if (c.get("branchOrderPilotAvailable") === true) return next(); // isolated fixture only
    return c.json({ message: "Not found." }, 404);
  });
}

// Register authentication once. Adding it per router caused every protected
// request to re-verify its token and query the user repeatedly.
app.use("*", authMiddleware);
if (env.BRANCH_OPERATIONS_ENABLED === "true") app.use("*", async(c,next)=>{c.set("branchCoreAvailable",true);await next()});
if (env.BRANCH_OPERATIONS_ENABLED === "true") app.use("*", legacyWriteGate);
app.use("/account/change-password", changePasswordLimiter);
if (env.PRIVATE_MEDIA_ENABLED === "true") {
  const store = createR2UploadStore({ accountId: env.R2_ACCOUNT_ID!, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! });
  mountPrivateMedia(app, true, store);
}
protectedRoutes.forEach((route) => {
  app.route("/", route);
});
if (env.BRANCH_OPERATIONS_ENABLED === "true") app.route("/", branchOperations);

export type AppType = typeof protectedRoutes[number];

export default app;
