import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "@/app";
import db from "@/db";
import { order } from "@/db/schema/order";
import { users } from "@/db/schema/auth";
import env from "@/env";

describe("order payments", () => {
  let token: string;
  const orderNumber = "LND123456";

  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values({ id: 1, name: "Test", email: "test@example.com", password: "not-used" });
    await db.insert(order).values({ ownerId: 1, customerName: "Test", customerPhone: "254700000000", totalAmount: 1000, paymentAmount: 700, orderNumber, status: "created" });
    token = await sign({ id: 1, email: "test@example.com", exp: Math.floor(Date.now() / 1000) + 60 }, env.AUTH_SECRET);
  });
  afterAll(() => rmSync("test.db", { force: true }));

  const pay = (amount: number) => app.request(`/orders/${orderNumber}/payment`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount, paymentMethod: "cash" }),
  });

  it("uses the negotiated amount, rejects invalid or excessive payments, and preserves the balance", async () => {
    expect((await pay(0)).status).toBe(422);
    expect((await pay(701)).status).toBe(400);
    expect((await pay(300)).status).toBe(200);
    expect((await pay(401)).status).toBe(400);
    expect((await pay(400)).status).toBe(200);
    expect((await pay(1)).status).toBe(400);
  });
});
