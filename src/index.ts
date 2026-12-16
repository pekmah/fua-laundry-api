import { serve } from "@hono/node-server";
import app from "./app";
import env from "./env";
import { startNotificationWorker } from "./lib/message";
import { createR2Store } from "./routes/private-media/r2-store";
import { verifyPrivateCanary } from "./routes/private-media/private-canary";

async function main() {
  if (env.PRIVATE_MEDIA_ENABLED === "true") {
    await verifyPrivateCanary(createR2Store({ accountId: env.R2_ACCOUNT_ID!, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! }), env.R2_CANARY_KEY!, env.R2_CANARY_BYTES!, env.R2_CANARY_SHA256!);
  }
  const port = env.PORT;
  console.log(`Server is running on port http://localhost:${port}`);
  serve({ fetch: app.fetch, port });
  startNotificationWorker();
}
void main().catch(() => { console.error('Server startup verification failed.'); process.exitCode = 1; });
