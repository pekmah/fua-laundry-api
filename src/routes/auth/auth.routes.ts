import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { insertUsersSchema, loginResponseSchema, loginSchema, selectUsersSchema } from "@/db/schema/auth";
import { notFoundSchema } from "@/lib/constants";

const tags = ["Auth"];

export const login = createRoute({
  path: "/auth/login",
  method: "post",
  request: {
    body: jsonContentRequired(
      loginSchema,
      "User login credentials",
    ),
  },
  tags,
  responses: {

    // missing body params(422)
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(loginSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      notFoundSchema,
      "Task not found",
    ),
    // add response for invalid credentials
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      notFoundSchema,
      "Invalid credentials",
    ),
    // 200
    [HttpStatusCodes.OK]: jsonContent(
      loginResponseSchema,
      "User login successful",
    ),
  },
});

// Signup route
export const signup = createRoute({
  path: "/auth/signup",
  method: "post",
  tags,
  request: {
    body: jsonContentRequired(
      insertUsersSchema,
      "User signup credentials",
    ),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      loginResponseSchema,
      "User signup successful",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(insertUsersSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "User already exists.",
    ),
  },
});

export type LoginRoute = typeof login;
export type SignupRoute = typeof signup;

// Public routes for quick admin tasks (risky - will be removed later)
export const listAllUsers = createRoute({
  path: "/auth/users",
  method: "get",
  tags,
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(selectUsersSchema),
      "The list of users",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      notFoundSchema,
      "Unauthorized access",
    ),
  },
});

export const deleteByEmail = createRoute({
  path: "/auth/users/{email}",
  method: "delete",
  tags,
  request: {
    params: z.object({ email: z.string().email() }),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({}), "Deleted user"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "User not found"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(z.object({ email: z.string() })),
      "The validation error(s)",
    ),
  },
});

export type ListAllUsersRoute = typeof listAllUsers;
export type DeleteByEmailRoute = typeof deleteByEmail;
