import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";

// Create user schema: id(autoincrement), name, email, password,phone(optional), timestamp
export const users = sqliteTable("users", {
  id: integer("id", { mode: "number" })
    .primaryKey({ autoIncrement: true }),
  name: text("name")
    .notNull(),
  email: text("email")
    .notNull()
    .unique(),
  password: text("password")
    .notNull(),
  role: text("role", { enum: ["admin", "staff"] }).notNull().default("staff"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  tokenVersion: integer("token_version").notNull().default(0),
  mustChangePassword: integer("must_change_password", { mode: "boolean" }).notNull().default(false),
  passwordExpiresAt: integer("password_expires_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
});

// Create select schema for users
export const selectUsersSchema = createSelectSchema(users)
  .omit({
    password: true,
    tokenVersion: true,
    passwordExpiresAt: true,
    updatedAt: true,
  });

export const insertUsersSchema = createInsertSchema(
  users,
  {
    password: schema => schema
      .min(8, "Password must be at least 8 characters long."),
    // .regex(
    //   /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[a-zA-Z\d]{8,}$/,
    //   "Password must contain at least one uppercase letter, one lowercase letter, and one number.",
    // ),
    email: schema => schema.email("Invalid email address."),
    name: schema => schema.min(1, "Name cannot be empty."),
  },
).required({
  name: true,
  email: true,
  password: true,
}).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  role: true,
  active: true,
  tokenVersion: true,
  mustChangePassword: true,
  passwordExpiresAt: true,
});

export const loginSchema = createSelectSchema(users, {
  password: schema => schema.min(1, "Password Required."),
  email: schema => schema.trim().email("Invalid email address."),
}).pick({
  email: true,
  password: true,
});

// login response schema: token, refreshToken, email.
export const loginResponseSchema = z.object({
  token: z.string()
    .nonempty("Token cannot be empty."),
  message: z.string(),
  user: selectUsersSchema,
});

export const patchUsersSchema = insertUsersSchema.partial().omit({
  password: true,
});

export const tokenPayloadSchema = z.object({
  id: z.number(),
  email: z.string(),
  exp: z.number(),
});

export const adminAudit = sqliteTable("admin_audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  actorId: integer("actor_id").notNull(),
  action: text("action").notNull(),
  target: text("target").notNull(),
  details: text("details"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});
