import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, expect, it } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { organisations } from "@/db/schema/tenancy";
import { eq } from "drizzle-orm";
import env from "@/env";

let first: string;
let second: string;
const req = (url: string, bearer: string, method = "GET", body?: unknown, key?: string) => app.request(url, { method, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
beforeAll(async () => {
  execSync("bun drizzle-kit push", { stdio: "ignore" });
  await db.insert(users).values([{ id: 1, name: "One", email: "org-one@example.test", password: "unused" }, { id: 2, name: "Two", email: "org-two@example.test", password: "unused" }]);
  first = await sign({ id: 1, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  second = await sign({ id: 2, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
});
afterAll(() => rmSync("test.db", { force: true }));

it("creates an owner and first branch atomically and keeps the registry private", async () => {
  expect((await app.request("/organisations")).status).toBe(401);
  const payload = { name: "First Laundry", branchName: "Main" };
  expect((await req("/organisations", first, "POST", payload)).status).toBe(400);
  const response = await req("/organisations", first, "POST", payload, "create-business-key-1234");
  expect(response.status).toBe(201);
  const saved = await response.json();
  expect(saved.branchScopedOperationsAvailable).toBe(false);
  expect((await (await req("/organisations", first)).json()).branchOrderPilotAvailable).toBe(false);
  expect(saved.organisation).toMatchObject({ name: "First Laundry", timezone: "Africa/Nairobi", currency: "KES" });
  expect((await (await req("/organisations", first, "POST", payload, "create-business-key-1234")).json()).branch.id).toBe(saved.branch.id);
  expect((await req("/organisations", first, "POST", { ...payload, name: "Changed" }, "create-business-key-1234")).status).toBe(409);
  expect((await (await req("/organisations", second)).json()).businesses).toEqual([]);
  const path = `/organisations/${saved.organisation.id}/branches`;
  expect((await req(path, second, "POST", { name: "East" }, "foreign-branch-key-1234")).status).toBe(404);
  const added = await (await req(path, first, "POST", { name: "East" }, "create-branch-key-1234")).json();
  expect((await (await req(path, first, "POST", { name: "East" }, "create-branch-key-1234")).json()).branch.id).toBe(added.branch.id);
  expect((await req(path, first, "POST", { name: " east " }, "duplicate-branch-key-12")).status).toBe(409);
  expect((await (await req("/organisations", first)).json()).businesses).toHaveLength(2);
  expect(await (await req("/operations/resolve", first, "POST", { kind: "branch", organisationId: saved.organisation.id, key: "create-branch-key-1234" })).json()).toMatchObject({ state: "committed", branchId: added.branch.id });
  expect(await (await req("/operations/resolve", second, "POST", { kind: "branch", organisationId: saved.organisation.id, key: "create-branch-key-1234" })).json()).toMatchObject({ state: "not_committed" });
  const fence = { kind: "organisation", key: "unused-business-key-1234" };
  expect(await (await req("/operations/resolve", first, "POST", fence)).json()).toEqual({ state: "not_committed" });
  expect((await req("/organisations", first, "POST", payload, fence.key)).status).toBe(409);
  await db.update(organisations).set({ active: false }).where(eq(organisations.id, saved.organisation.id));
  expect(await (await req("/operations/resolve", first, "POST", { kind: "organisation", key: "create-business-key-1234" })).json()).toEqual({ state: "committed_unavailable" });
  expect((await req("/organisations", first, "POST", payload, "create-business-key-1234")).status).toBe(409);
  expect((await req(path, first, "POST", { name: "East" }, "create-branch-key-1234")).status).toBe(404);
});

it("rejects a session revoked after authentication before registry transactions", async () => {
  const { Hono } = await import("hono");
  const { default: registry } = await import("./organisations.index");
  const { default: operations } = await import("@/routes/operations/operations.index");
  const stale = new Hono();
  stale.use("*", async (c, next) => { c.set("user", { id: 1, version: 0 } as any); await next(); });
  stale.route("/", registry); stale.route("/", operations);
  const call = (url: string, body?: unknown) => stale.request(url, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "Idempotency-Key": "revoked-session-key-1234" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const counts = async () => Promise.all(["organisations", "branches", "branch_memberships", "idempotency_keys"].map(async table => (await db.$client.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n));
  const before = await counts();
  for (const mutation of [{ tokenVersion: 1, active: true, mustChangePassword: false }, { tokenVersion: 0, active: false, mustChangePassword: false }, { tokenVersion: 0, active: true, mustChangePassword: true }]) {
    await db.update(users).set(mutation).where(eq(users.id, 1));
    expect((await call("/organisations")).status).toBe(401);
    expect((await call("/organisations", { name: "Revoked", branchName: "Main" })).status).toBe(401);
    expect((await call("/organisations/1/branches", { name: "Revoked" })).status).toBe(401);
    expect((await call("/operations/resolve", { kind: "organisation", key: "revoked-session-key-1234" })).status).toBe(401);
    expect((await call("/operations/resolve", { kind: "branch", organisationId: 1, key: "revoked-session-key-1234" })).status).toBe(401);
    expect((await call("/operations/resolve", { kind: "order", key: "revoked-session-key-1234" })).status).toBe(401);
    expect((await call("/operations/resolve", { kind: "payment", orderNumber: "LND000001", key: "revoked-session-key-1234" })).status).toBe(401);
  }
  expect(await counts()).toEqual(before);
  await db.update(users).set({ active: true, tokenVersion: 0, mustChangePassword: false }).where(eq(users.id, 1));
});
