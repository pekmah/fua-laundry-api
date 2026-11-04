import configureOpenAPI from "@/lib/configure-open-api";
import createApp from "@/lib/create-app";
import auth from "@/routes/auth/auth.index";
import index from "@/routes/index.route";
import laundryCategories from "@/routes/laundry/categories/categories.index";
import orders, { publicOrderRoutes } from "@/routes/laundry/orders/orders.index";
import tasks from "@/routes/tasks/tasks.index";
import users from "@/routes/users/users.index";

import { authMiddleware } from "./middlewares/auth";
import { rateLimiter } from "hono-rate-limiter";

const app = createApp();

configureOpenAPI(app);

app.get("/health", c => c.json({ status: "ok" }));

// The public edge must overwrite X-Real-IP, and the API must remain private
// behind it. This in-memory limit assumes one API instance.
const authLimiter = rateLimiter({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: c => c.req.header("X-Real-IP") ?? "unknown", standardHeaders: "draft-7" });
app.use("/auth/login", authLimiter);
app.use("/auth/signup", authLimiter);

app.route("/", auth);

const protectedRoutes = [
  index,
  users,
  tasks,
  laundryCategories,
  orders,
] as const;

// public routes
const publicRoutes = [
  publicOrderRoutes,
];

publicRoutes.forEach((route) => {
  app.route("/public", route);
});

protectedRoutes.forEach((route) => {
  app.use("*", authMiddleware).route("/", route);
});

export type AppType = typeof protectedRoutes[number];

export default app;
