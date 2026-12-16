import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { laundryItem, order } from "@/db/schema/order";
import { qualityEvents, trackedUnits, unitLabels, unitLabelPrintRequests, unitScans } from "@/db/schema/tracked-units";
import env from "@/env";

describe("tracked garment and bag identity", () => {
  let token: string;
  let otherToken: string;
  let itemId: number;
  const orderNumber = "LND-TRACK-001";
  const request = (path: string, method = "GET", body?: unknown, key?: string, bearer = token) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([
      { id: 101, name: "First", email: "tracked-first@example.test", password: "unused" },
      { id: 102, name: "Second", email: "tracked-second@example.test", password: "unused" },
    ]);
    await db.insert(laundryCategories).values({ id: 101, ownerId: 101, name: "Tracked service", unit: "piece", unitPrice: 100 });
    const [created] = await db.insert(order).values({ ownerId: 101, customerName: "Customer", customerPhone: "254700000000", totalAmount: 300, paymentAmount: 300, orderNumber, status: "created" }).returning();
    const [item] = await db.insert(laundryItem).values({ orderId: created.id, laundryCategoryId: 101, quantity: 3 }).returning();
    itemId = item.id;
    token = await sign({ id: 101, email: "tracked-first@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
    otherToken = await sign({ id: 102, email: "tracked-second@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  });
  afterAll(() => rmSync("test.db", { force: true }));

  it("labels two garments and one bag without changing item quantity or price", async () => {
    const create = (body: unknown, key: string, bearer = token) => request(`/orders/${orderNumber}/tracked-units`, "POST", body, key, bearer);
    const garment = { laundryItemId: itemId, kind: "garment", coveredQuantity: 1, conditionNote: "Loose button" };
    expect((await create(garment, "missing-idempotency-key", otherToken)).status).toBe(404);
    expect((await create({ ...garment, coveredQuantity: 2 }, "garment-invalid-quantity")).status).toBe(422);
    const firstResponse = await create(garment, "garment-one-key-12345");
    expect(firstResponse.status).toBe(201);
    const first = await firstResponse.json();
    const repeated = await (await create(garment, "garment-one-key-12345")).json();
    expect(repeated.id).toBe(first.id);
    expect(repeated.labelCode).toBe(first.labelCode);
    expect((await create({ ...garment, conditionNote: "Different" }, "garment-one-key-12345")).status).toBe(409);
    const second = await (await create({ ...garment, conditionNote: null }, "garment-two-key-12345")).json();
    const bag = await (await create({ laundryItemId: itemId, kind: "bag", coveredQuantity: 1 }, "bag-one-key-123456789")).json();
    expect(new Set([first.labelCode, second.labelCode, bag.labelCode]).size).toBe(3);
    expect((await create(garment, "garment-four-key-1234")).status).toBe(409);
    expect((await db.select().from(trackedUnits)).map(unit => unit.coveredQuantity)).toEqual([1, 1, 1]);
    const [unchanged] = await db.select().from(laundryItem);
    expect(unchanged.quantity).toBe(3);
    expect((await request(`/orders/${orderNumber}/tracked-units`, "GET", undefined, undefined, otherToken)).status).toBe(404);
    expect(await (await request(`/orders/${orderNumber}/tracked-units`)).json()).toHaveLength(3);
    expect((await request(`/unit-labels/${first.labelCode}`, "GET", undefined, undefined, otherToken)).status).toBe(404);
    expect((await request(`/unit-labels/${first.labelCode}`)).status).toBe(200);
  });

  it("retires a damaged code, retains its history, and audits print requests", async () => {
    const [unit] = await db.select().from(trackedUnits);
    const [old] = await db.select().from(unitLabels);
    const path = `/tracked-units/${unit.id}/reissue-label`;
    expect((await request(path, "POST", { reason: "Damaged label" }, "reissue-other-user-123", otherToken)).status).toBe(404);
    const response = await request(path, "POST", { reason: "Damaged label" }, "reissue-label-key-123");
    expect(response.status).toBe(201);
    const replacement = await response.json();
    expect(replacement.labelCode).not.toBe(old.code);
    expect((await request(`/unit-labels/${old.code}`)).status).toBe(404);
    expect((await request(`/unit-labels/${replacement.labelCode}`)).status).toBe(200);
    expect((await db.select().from(unitLabels)).filter(label => label.trackedUnitId === unit.id)).toHaveLength(2);
    expect((await (await request(path, "POST", { reason: "Damaged label" }, "reissue-label-key-123")).json()).labelCode).toBe(replacement.labelCode);
    const printPath = `/tracked-units/${unit.id}/label-print-requests`;
    expect((await request(printPath, "POST", {}, "print-label-key-12345")).status).toBe(201);
    expect((await request(printPath, "POST", {}, "print-label-key-12345")).status).toBe(201);
    const requests = await db.select().from(unitLabelPrintRequests);
    expect(requests).toHaveLength(1);
    expect(requests[0].requestedBy).toBe(101);
    expect((await request(path, "POST", { reason: "Missing replacement" }, "another-reissue-key-123")).status).toBe(201);
    expect((await request(printPath, "POST", {}, "print-label-key-12345")).status).toBe(409);
  });

  it("records intake and packing scans while stopping a foreign-order label", async () => {
    const [expected] = await db.insert(order).values({ ownerId: 101, customerName: "Expected", customerPhone: "254700000000", totalAmount: 100, paymentAmount: 100, orderNumber: "SCAN-EXPECTED", status: "created" }).returning();
    const [foreign] = await db.insert(order).values({ ownerId: 101, customerName: "Other", customerPhone: "254700000000", totalAmount: 100, paymentAmount: 100, orderNumber: "SCAN-OTHER", status: "created" }).returning();
    const [expectedItem] = await db.insert(laundryItem).values({ orderId: expected.id, laundryCategoryId: 101, quantity: 1 }).returning();
    const [foreignItem] = await db.insert(laundryItem).values({ orderId: foreign.id, laundryCategoryId: 101, quantity: 1 }).returning();
    const [expectedUnit] = await db.insert(trackedUnits).values({ laundryItemId: expectedItem.id, kind: "garment", coveredQuantity: 1 }).returning();
    const [foreignUnit] = await db.insert(trackedUnits).values({ laundryItemId: foreignItem.id, kind: "garment", coveredQuantity: 1 }).returning();
    const expectedCode = `LDR-${"A".repeat(22)}`;
    const foreignCode = `LDR-${"B".repeat(22)}`;
    await db.insert(unitLabels).values([{ trackedUnitId: expectedUnit.id, code: expectedCode, reason: "initial" }, { trackedUnitId: foreignUnit.id, code: foreignCode, reason: "initial" }]);
    await db.insert(laundryCategories).values({ id: 102, ownerId: 102, name: "Other account service", unit: "piece", unitPrice: 100 });
    const [otherAccountOrder] = await db.insert(order).values({ ownerId: 102, customerName: "Private", customerPhone: "254700000000", totalAmount: 100, paymentAmount: 100, orderNumber: "SCAN-PRIVATE", status: "created" }).returning();
    const [otherAccountItem] = await db.insert(laundryItem).values({ orderId: otherAccountOrder.id, laundryCategoryId: 102, quantity: 1 }).returning();
    const [otherAccountUnit] = await db.insert(trackedUnits).values({ laundryItemId: otherAccountItem.id, kind: "garment", coveredQuantity: 1 }).returning();
    const privateCode = `LDR-${"D".repeat(22)}`;
    await db.insert(unitLabels).values({ trackedUnitId: otherAccountUnit.id, code: privateCode, reason: "initial" });
    const scan = (code: string, checkpoint: "intake" | "packing", key: string, bearer = token) => request("/orders/SCAN-EXPECTED/unit-scans", "POST", { code, checkpoint }, key, bearer);

    expect((await (await scan(foreignCode, "packing", "foreign-scan-key-12345")).json()).result).toBe("foreign_order");
    expect((await (await scan(expectedCode, "packing", "early-pack-key-123456")).json()).result).toBe("wrong_stage");
    expect((await (await scan(`LDR-${"C".repeat(22)}`, "intake", "unknown-scan-key-1234")).json()).result).toBe("unknown_label");
    expect((await (await scan(privateCode, "intake", "private-scan-key-1234")).json()).result).toBe("unknown_label");
    const intake = await scan(expectedCode, "intake", "intake-scan-key-12345");
    expect(intake.status).toBe(201);
    expect((await (await scan(expectedCode, "intake", "intake-scan-key-12345")).json()).id).toBe((await intake.json()).id);
    await db.insert(qualityEvents).values({ unitId: expectedUnit.id, kind: "pass", recordedBy: 101 });
    expect((await scan(expectedCode, "packing", "packing-scan-key-1234")).status).toBe(201);
    const [updated] = await db.select().from(trackedUnits).where(eq(trackedUnits.id, expectedUnit.id));
    expect(updated.state).toBe("packed");
    const [untouched] = await db.select().from(trackedUnits).where(eq(trackedUnits.id, foreignUnit.id));
    expect(untouched.state).toBe("registered");
    const scans = await db.select().from(unitScans).where(eq(unitScans.expectedOrderId, expected.id));
    expect(scans.map(row => row.result)).toEqual(["foreign_order", "wrong_stage", "unknown_label", "unknown_label", "accepted", "accepted"]);
    expect((await request("/orders/SCAN-EXPECTED/unit-scans", "GET", undefined, undefined, otherToken)).status).toBe(404);
    const history = await (await request("/orders/SCAN-EXPECTED/unit-scans")).json();
    expect(history).toHaveLength(6);
    expect(history[0]).toMatchObject({ result: "foreign_order", trackedUnitId: foreignUnit.id });
  });
});
