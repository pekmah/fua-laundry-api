import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { adminAudit } from "@/db/schema/auth";
import { ZOD_ERROR_CODES, ZOD_ERROR_MESSAGES } from "@/lib/constants";
import { isPricingConflict } from "@/lib/pricing-conflict";
import { requireCurrentSession } from "@/lib/current-session";

import type { CreateRoute, GetOneRoute, ListRoute, PatchRoute, RemoveRoute } from "./categories.routes";

export const list: AppRouteHandler<ListRoute> = async (c) => {
  const ownerId = (c.get("user") as unknown as { id: number }).id;
  const categories = await db.query.laundryCategories.findMany({ where: and(eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId), eq(laundryCategories.active, true)) });
  return c.json(categories, HttpStatusCodes.OK);
};

export const create: AppRouteHandler<CreateRoute> = async (c) => {
  const category = c.req.valid("json");
  const ownerId = (c.get("user") as unknown as { id: number }).id;
  try {
  const [inserted] = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    const existingCategory = await tx.query.laundryCategories.findFirst({
      where: and(eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId), eq(laundryCategories.active, true), sql`lower(trim(${laundryCategories.name})) = lower(trim(${category.name}))`),
    });
    if (existingCategory) throw new HTTPException(409, { message: "Category already exists." });
    const rows = await tx.insert(laundryCategories).values({ ...category, ownerId }).returning();
    const user = c.get("user") as unknown as { id: number } | undefined;
    if (user) await tx.insert(adminAudit).values({ actorId: user.id, action: "service.created", target: `service:${rows[0].id}`, details: JSON.stringify(category) });
    return rows;
  });
  return c.json(inserted, HttpStatusCodes.OK);
  } catch (error) {
    if (isPricingConflict(error)) return c.json({ message: "Category already exists." }, HttpStatusCodes.CONFLICT);
    throw error;
  }
};

export const getOne: AppRouteHandler<GetOneRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const ownerId = (c.get("user") as unknown as { id: number }).id;
  const category = await db.query.laundryCategories.findFirst({
    where(fields, operators) {
      return and(operators.eq(fields.id, id), operators.eq(fields.ownerId, ownerId), isNull(fields.branchId));
    },
  });

  if (!category) {
    return c.json(
      {
        message: HttpStatusPhrases.NOT_FOUND,
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(category, HttpStatusCodes.OK);
};

export const patch: AppRouteHandler<PatchRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const updates = c.req.valid("json");
  const ownerId = (c.get("user") as unknown as { id: number }).id;

  if (Object.keys(updates).length === 0) {
    return c.json(
      {
        success: false,
        error: {
          issues: [
            {
              code: ZOD_ERROR_CODES.INVALID_UPDATES,
              path: [],
              message: ZOD_ERROR_MESSAGES.NO_UPDATES,
            },
          ],
          name: "ZodError",
        },
      },
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  try {
  const [category] = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    const before = await tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.id, id), eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId)) });
    if (!before) return [];
    if (updates.name && before.active) {
      const duplicate = await tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId), eq(laundryCategories.active, true), ne(laundryCategories.id, id), sql`lower(trim(${laundryCategories.name})) = lower(trim(${updates.name}))`) });
      if (duplicate) throw new HTTPException(409, { message: "A service with this name already exists" });
    }
    const rows = await tx.update(laundryCategories).set(updates).where(and(eq(laundryCategories.id, id), eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId))).returning();
    const user = c.get("user") as unknown as { id: number } | undefined;
    if (before && user) await tx.insert(adminAudit).values({ actorId: user.id, action: "service.updated", target: `service:${id}`, details: JSON.stringify({ before, after: updates }) });
    return rows;
  });

  if (!category) {
    return c.json(
      {
        message: HttpStatusPhrases.NOT_FOUND,
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(category, HttpStatusCodes.OK);
  } catch (error) {
    if (isPricingConflict(error)) throw new HTTPException(409, { message: "A service with this name already exists" });
    throw error;
  }
};

export const remove: AppRouteHandler<RemoveRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const ownerId = (c.get("user") as unknown as { id: number }).id;
  const result = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    const result = await tx.update(laundryCategories).set({ active: false }).where(and(eq(laundryCategories.id, id), eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId)));
    const user = c.get("user") as unknown as { id: number } | undefined;
    if (result.rowsAffected && user) await tx.insert(adminAudit).values({ actorId: user.id, action: "service.disabled", target: `service:${id}` });
    return result;
  });

  if (result.rowsAffected === 0) {
    return c.json(
      {
        message: HttpStatusPhrases.NOT_FOUND,
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.body(null, HttpStatusCodes.NO_CONTENT);
};
