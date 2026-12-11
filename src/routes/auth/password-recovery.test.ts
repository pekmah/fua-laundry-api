import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { hashSync } from "bcrypt-ts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";

const { send } = vi.hoisted(() => ({ send: vi.fn(async (_mail: { text: string }) => {}) }));
vi.mock("@/lib/mailer", () => ({ configuredMailer: () => ({ send, close() {} }) }));

const email = "recovery@example.test";
const previous = "previous-password";
const next = "replacement-password";
const post = (path: string, data: object) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
const request = (address: string) => post("/auth/password-reset/request", { email: address });
const confirm = (code: string) => post("/auth/password-reset/confirm", { email, code, newPassword: next });
beforeAll(async () => {
  execFileSync("bun", ["drizzle-kit", "push"], { stdio: "ignore" });
  await db.insert(users).values({ email, name: "Recovery test", password: hashSync(previous, 4) });
});
afterAll(() => rmSync("test.db", { force: true }));

it("delivers a code for an eligible account, enforces expiry, resets once and revokes prior sessions", async () => {
  const session = await post("/auth/login", { email, password: previous });
  const { token } = await session.json() as { token: string };
  const unknown = await request("missing@example.test");
  expect(send).not.toHaveBeenCalled();
  const eligible = await request(email.toUpperCase());
  expect(eligible.status).toBe(202);
  expect(await eligible.json()).toEqual(await unknown.json());
  const code = send.mock.calls[0][0].text.match(/code is ([0-9A-F]{12})/)![1];
  const future = Date.now() + 21 * 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(future);
  try { expect((await confirm(code)).status).toBe(400); } finally { clock.mockRestore(); }
  expect((await confirm(code)).status).toBe(200);
  expect((await confirm(code)).status).toBe(400);
  expect((await post("/auth/login", { email, password: previous })).status).toBe(401);
  expect((await post("/auth/login", { email, password: next })).status).toBe(200);
  expect((await app.request("/payment-modes", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
});
