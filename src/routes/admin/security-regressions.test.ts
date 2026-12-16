import { execSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { compareSync, genSaltSync, hashSync } from "bcrypt-ts";
import { eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import env from "@/env";

const expiry = () => Math.floor(Date.now() / 1000) + 3600;
const json = { "Content-Type": "application/json" };
const login = (email: string, password: string, headers: Record<string, string> = {}) => app.request("/auth/login", { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify({ email, password }) });
const bearer = (token: string, headers: Record<string, string> = {}) => ({ ...json, Authorization: `Bearer ${token}`, ...headers });

describe("account and rate-limit regressions", () => {
  let adminToken: string;
  let staffToken: string;
  let raceToken: string;
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([
      { id: 1, name: "Admin", email: "admin-sec@example.test", role: "admin", password: hashSync("admin-password-long", genSaltSync(4)) },
      { id: 2, name: "Staff", email: "staff-sec@example.test", role: "staff", password: hashSync("staff-password-long", genSaltSync(4)) },
      { id: 3, name: "Race", email: "race@example.test", role: "staff", password: hashSync("race-password-long", genSaltSync(4)) },
      { id: 4, name: "Legacy", email: "Mixed.Legacy@example.test", role: "admin", password: hashSync("legacy-password-long", genSaltSync(4)) },
    ]);
    adminToken = await sign({ id: 1, email: "admin-sec@example.test", version: 0, exp: expiry() }, env.AUTH_SECRET);
    staffToken = await sign({ id: 2, email: "staff-sec@example.test", version: 0, exp: expiry() }, env.AUTH_SECRET);
    raceToken = await sign({ id: 3, email: "race@example.test", version: 0, exp: expiry() }, env.AUTH_SECRET);
  });
  afterAll(() => { vi.restoreAllMocks(); rmSync("test.db", { force: true }); });

  it("lets a unique mixed-case legacy account sign in without merging colliding identities", async () => {
    expect((await login("mixed.legacy@example.test", "legacy-password-long", { "X-Real-IP": "192.0.2.10" })).status).toBe(200);
    const duplicate = await app.request("/admin/users", { method: "POST", headers: bearer(adminToken), body: JSON.stringify({ name: "Duplicate", email: "MIXED.LEGACY@example.test", role: "staff", password: "temporary-password-long" }) });
    expect(duplicate.status).toBe(409);
    expect((await app.request("/admin/users/2", { method: "PATCH", headers: bearer(adminToken), body: JSON.stringify({ email: "MIXED.LEGACY@example.test" }) })).status).toBe(409);
    expect((await app.request("/users/2", { method: "PATCH", headers: bearer(staffToken), body: JSON.stringify({ email: "MIXED.LEGACY@example.test" }) })).status).toBe(409);
    expect((await app.request("/auth/signup", { method: "POST", headers: json, body: JSON.stringify({ name: "Duplicate", email: "MIXED.LEGACY@example.test", password: "temporary-password-long" }) })).status).toBe(409);
    // drizzle-kit push does not create our SQL triggers: seed a legacy conflict
    // deliberately to verify login fails closed rather than choosing a record.
    await db.insert(users).values({ name: "Collision", email: "mixed.legacy@example.test", password: hashSync("other-password-long", genSaltSync(4)) });
    expect((await login("Mixed.Legacy@example.test", "legacy-password-long", { "X-Real-IP": "192.0.2.10" })).status).toBe(401);
    expect((await login("mixed.legacy@example.test", "other-password-long", { "X-Real-IP": "192.0.2.10" })).status).toBe(401);
  });

  it("does not allow an already-verified password change to overwrite an administrator reset", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const original = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction");
    spy.mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => { entered(); await gate; return original(...args); }) as typeof db.transaction);
    try {
      const pending = app.request("/account/change-password", { method: "POST", headers: bearer(raceToken), body: JSON.stringify({ currentPassword: "race-password-long", newPassword: "stale-password-long" }) });
      await reached;
      const reset = await app.request("/admin/users/3/reset-password", { method: "POST", headers: bearer(adminToken), body: JSON.stringify({ password: "admin-reset-password" }) });
      expect(reset.status).toBe(200);
      release();
      expect((await pending).status).toBe(409);
      const saved = await db.query.users.findFirst({ where: eq(users.id, 3) });
      expect(saved?.mustChangePassword).toBe(true);
      expect(compareSync("admin-reset-password", saved!.password)).toBe(true);
      expect(compareSync("stale-password-long", saved!.password)).toBe(false);
    } finally { release(); spy.mockRestore(); }
  });

  it("isolates required password changes from failed logins on the same IP", async () => {
    const headers = { "X-Real-IP": "192.0.2.20" };
    for (let i = 0; i < 10; i++) expect((await login("no-one@example.test", "wrong", headers)).status).toBe(401);
    expect((await login("no-one@example.test", "wrong", headers)).status).toBe(429);
    expect((await login("admin-sec@example.test", "admin-password-long", headers)).status).toBe(200);
    const response = await app.request("/account/change-password", { method: "POST", headers: bearer(staffToken, headers), body: JSON.stringify({ currentPassword: "staff-password-long", newPassword: "staff-password-replaced" }) });
    expect(response.status).toBe(200);
  });

  it("uses authenticated panel client addresses and rejects forged proxy headers", async () => {
    const previous = env.FUA_PANEL_RATE_LIMIT_SECRET;
    const secret = "synthetic-panel-test-secret-at-least-32-characters";
    env.FUA_PANEL_RATE_LIMIT_SECRET = secret;
    const signed = (ip: string, email: string) => {
      const time = String(Math.floor(Date.now() / 1000));
      return { "X-Real-IP": "192.0.2.30", "X-Fua-Client-IP": ip, "X-Fua-Client-Time": time, "X-Fua-Client-Signature": createHmac("sha256", secret).update(`${ip}\n${time}\n${email.toLowerCase()}\nPOST\n/auth/login`).digest("hex") };
    };
    try {
      for (let i = 0; i < 60; i++) expect((await login(`noise${i}@example.test`, "wrong", signed("203.0.113.10", `noise${i}@example.test`))).status).toBe(401);
      expect((await login("overflow@example.test", "wrong", signed("203.0.113.10", "overflow@example.test"))).status).toBe(429);
      expect((await login("admin-sec@example.test", "admin-password-long", signed("203.0.113.11", "admin-sec@example.test"))).status).toBe(200);
      expect((await login("admin-sec@example.test", "admin-password-long", { ...signed("203.0.113.12", "admin-sec@example.test"), "X-Fua-Client-Signature": "0".repeat(64) })).status).toBe(403);
      expect((await login("admin-sec@example.test", "admin-password-long", signed("203.0.113.12", "other@example.test"))).status).toBe(403);
    } finally { env.FUA_PANEL_RATE_LIMIT_SECRET = previous; }
  });
});
