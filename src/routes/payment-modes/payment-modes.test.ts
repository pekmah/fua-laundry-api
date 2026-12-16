import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import env from "@/env";

describe("account payment modes", () => {
  let alice: string;
  let bob: string;
  const call = (method: string, path: string, token?: string, body?: unknown) => app.request(path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([{ id: 1, name: "Alice", email: "alice@example.test", password: "unused" }, { id: 2, name: "Bob", email: "bob@example.test", password: "unused" }]);
    alice = await sign({ id: 1, email: "alice@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
    bob = await sign({ id: 2, email: "bob@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  });
  afterAll(() => { rmSync("test.db", { force: true }); });

  it("requires authentication and seeds the defaults once for the signed-in user", async () => {
    expect((await call("GET", "/payment-modes")).status).toBe(401);
    expect((await call("POST", "/payment-modes/setup", alice)).status).toBe(200);
    expect((await call("POST", "/payment-modes/setup", alice)).status).toBe(200);
    const list = await (await call("GET", "/payment-modes", alice)).json();
    expect(list.map((item: any) => item.name)).toEqual(["M-Pesa", "Cash", "Bank", "Card"]);
    expect(await (await call("GET", "/payment-modes", bob)).json()).toEqual([]);
  });

  it("limits create, edit and delete to the owner and keeps removed defaults removed", async () => {
    const created = await call("POST", "/payment-modes", alice, { name: "  Voucher  " });
    expect(created.status).toBe(201);
    const item = await created.json();
    expect(item.name).toBe("Voucher");
    expect((await call("PATCH", `/payment-modes/${item.id}`, bob, { name: "Taken" })).status).toBe(404);
    expect((await call("DELETE", `/payment-modes/${item.id}`, bob)).status).toBe(404);
    expect((await call("PATCH", `/payment-modes/${item.id}`, alice, { name: "Transfer" })).status).toBe(200);
    expect((await call("POST", "/payment-modes", alice, { name: " " })).status).toBe(422);
    const modes = await (await call("GET", "/payment-modes", alice)).json();
    const cash = modes.find((mode: any) => mode.name === "Cash");
    expect((await call("DELETE", `/payment-modes/${cash.id}`, alice)).status).toBe(200);
    expect((await call("POST", "/payment-modes/setup", alice)).status).toBe(200);
    expect((await (await call("GET", "/payment-modes", alice)).json()).map((mode: any) => mode.name)).toEqual(["M-Pesa", "Bank", "Card", "Transfer"]);
    expect((await call("POST", "/payment-modes/setup", bob)).status).toBe(200);
    expect((await (await call("GET", "/payment-modes", bob)).json()).map((mode: any) => mode.name)).toEqual(["M-Pesa", "Cash", "Bank", "Card"]);
  });
});
