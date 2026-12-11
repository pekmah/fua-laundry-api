/* eslint-disable node/no-process-env */
import { config } from "dotenv";
import { expand } from "dotenv-expand";
import path from "node:path";
import { z } from "zod";

expand(config({
  path: path.resolve(
    process.cwd(),
    process.env.NODE_ENV === "test" ? ".env.test" : ".env",
  ),
}));

const EnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().default(9999),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),
  DATABASE_URL: z.string().url(),
  AUTH_SECRET: z.string(),
  SIGNUP_KEY: z.string().min(32).optional(),
  FUA_PANEL_RATE_LIMIT_SECRET: z.string().min(32).optional(),
  DATABASE_AUTH_TOKEN: z.string().optional(),
  ORDER_PREFIX: z.string().default("LND"),

  OPENWA_BASE_URL: z.string().url().optional(),
  OPENWA_SESSION_ID: z.string().optional(),
  OPENWA_API_KEY: z.string().optional(),
  TRACKING_BASE_URL: z.string().url().optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: z.string().email().optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.string().email().optional(),
}).superRefine((input, ctx) => {
  const openwa = [input.OPENWA_BASE_URL, input.OPENWA_SESSION_ID, input.OPENWA_API_KEY];
  if (openwa.some(Boolean) && !openwa.every(Boolean)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OPENWA_BASE_URL"], message: "Configure all OpenWA settings together" });
  }
  const smtp = [input.SMTP_HOST, input.SMTP_PORT, input.SMTP_USER, input.SMTP_PASSWORD, input.SMTP_FROM];
  if (smtp.some(Boolean) && !smtp.every(Boolean)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SMTP_HOST"], message: "Configure all SMTP settings together" });
  }
  if (input.SMTP_PORT && input.SMTP_PORT !== 465 && input.SMTP_PORT !== 587) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SMTP_PORT"], message: "SMTP port must be 465 (TLS) or 587 (STARTTLS)" });
  }
  if (input.NODE_ENV === "production" && input.AUTH_SECRET.length < 32) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["AUTH_SECRET"], message: "Must be at least 32 characters in production" });
  }
  if (input.NODE_ENV === "production" && !input.DATABASE_URL.startsWith("file:") && !input.DATABASE_AUTH_TOKEN) {
    ctx.addIssue({
      code: z.ZodIssueCode.invalid_type,
      expected: "string",
      received: "undefined",
      path: ["DATABASE_AUTH_TOKEN"],
      message: "Must be set when NODE_ENV is 'production'",
    });
  }
});

export type env = z.infer<typeof EnvSchema>;

// eslint-disable-next-line ts/no-redeclare
const { data: env, error } = EnvSchema.safeParse(process.env);

if (error) {
  console.error("❌ Invalid env:");
  console.error(JSON.stringify(error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export default env!;
