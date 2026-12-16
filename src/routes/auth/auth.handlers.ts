import { compareSync, genSaltSync, hashSync } from "bcrypt-ts";
import { eq, sql } from "drizzle-orm";
import { sign as signJWT } from "hono/jwt";
import { HTTPException } from "hono/http-exception";
import { timingSafeEqual } from "node:crypto";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import { users } from "@/db/schema/auth";
import env from "@/env";
import { isEmailConflict, normalizeEmail } from "@/lib/email-identity";

import type { DeleteByEmailRoute, ListAllUsersRoute, LoginRoute, SignupRoute } from "./auth.routes";

export const login: AppRouteHandler<LoginRoute> = async (c) => {
  const { email: providedEmail, password } = c.req.valid("json");
  const email = normalizeEmail(providedEmail);

  const matches = await db.query.users.findMany({ where: sql`lower(trim(${users.email})) = ${email}`, limit: 2 });
  // Existing case-colliding records must be resolved by an administrator;
  // never silently choose an identity based on capitalization or password.
  const user = matches.length === 1 ? matches[0] : undefined;

  // // User not found
  if (!user || !user.active) {
    return c.json(
      {
        message: "Invalid credentials",
      },
      HttpStatusCodes.UNAUTHORIZED,
    );
  }

  // Invalid credentials
  const passwordMatch = compareSync(password, user.password);
  if (!passwordMatch) {
    return c.json({
      message: "Invalid credentials",
    }, HttpStatusCodes.UNAUTHORIZED);
  }
  if (user.mustChangePassword && user.passwordExpiresAt && user.passwordExpiresAt.getTime() <= Date.now()) {
    throw new HTTPException(401, { message: "Temporary password expired; contact an administrator" });
  }

  const payload = {
    id: user.id,
    email: user.email,
    version: user.tokenVersion,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24,
  };

  const token = await signJWT(payload, env.AUTH_SECRET);

  return c.json({
    token,
    message: "User login successful",
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      active: user.active,
      mustChangePassword: user.mustChangePassword,
      createdAt: user.createdAt,
    },
  }, HttpStatusCodes.OK);
};

export const signup: AppRouteHandler<SignupRoute> = async (c) => {
  if (env.NODE_ENV === "production") {
    const provided = c.req.header("X-Signup-Key") ?? "";
    const expected = env.SIGNUP_KEY ?? "";
    if (!expected || Buffer.byteLength(provided) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
      throw new HTTPException(403, { message: "Registration is closed" });
    }
  }
  const { email: providedEmail, password, name } = c.req.valid("json");
  const email = normalizeEmail(providedEmail);
  const salt = genSaltSync(10);
  const hashedPassword = hashSync(password, salt);

  // Check if user already exists(by phone or email)
  const existingUser = await db.query.users.findFirst({
    where: sql`lower(trim(${users.email})) = ${email}`,
  });
  if (existingUser) {
    return c.json({
      message: "User already exists. Please login.",
    }, HttpStatusCodes.CONFLICT);
  }

  let newUser: typeof users.$inferSelect;
  try {
    [newUser] = await db.insert(users).values({ email, password: hashedPassword, name }).returning();
  } catch (error) {
    if (isEmailConflict(error)) return c.json({ message: "User already exists. Please login." }, HttpStatusCodes.CONFLICT);
    throw error;
  }

  const payload = {
    id: newUser.id,
    email: newUser.email,
    version: newUser.tokenVersion,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24,
  };

  const token = await signJWT(payload, env.AUTH_SECRET);

  return c.json({
    message: "User signup successful",
    token,
    user: {
      id: newUser.id,
      email: newUser.email,
      name: newUser.name,
      role: newUser.role,
      active: newUser.active,
      mustChangePassword: newUser.mustChangePassword,
      createdAt: newUser.createdAt,
    },
  }, HttpStatusCodes.OK);
};

export const getAllUsers: AppRouteHandler<ListAllUsersRoute> = async (c) => {
  const allUsers = await db.query.users.findMany();
  return c.json(allUsers, HttpStatusCodes.OK);
};

export const deleteByEmail: AppRouteHandler<DeleteByEmailRoute> = async (c) => {
  const { email } = c.req.valid("param");

  const [deleted] = await db.delete(users)
    .where(eq(users.email, email))
    .returning();

  if (!deleted) {
    return c.json({ message: "User not found" }, HttpStatusCodes.NOT_FOUND);
  }

  return c.json({}, HttpStatusCodes.OK);
};
