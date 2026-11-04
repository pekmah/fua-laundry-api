import { pinoLogger as logger } from "hono-pino";
import pino from "pino";
import pretty from "pino-pretty";

import env from "@/env";

export function pinoLogger() {
  return logger({
    pino: pino({
      level: env.LOG_LEVEL || "info",
      redact: { paths: ["req.headers.authorization", "req.headers['x-tracking-token']", "req.headers['x-signup-key']"], censor: "[redacted]" },
    }, pretty({ colorize: true })),
  });
}
