import { serve } from "@hono/node-server";
import app from "./app";
import env from "./env";
import { startNotificationWorker } from "./lib/message";
import { createR2Store } from "./routes/private-media/r2-store";
import { verifyPrivateCanary } from "./routes/private-media/private-canary";
import { processDrain } from "./lib/process-drain";
import { createGracefulShutdown } from "./lib/graceful-shutdown";
import db from "./db";
import { verifyBranchReadiness } from "./routes/branch-operations/branch-readiness";

let beginShutdown:(()=>Promise<void>)|undefined;
const signal=()=>{if(beginShutdown)void beginShutdown();else {console.error('Startup interrupted before drain was ready.');process.exit(1)}};
process.on('SIGTERM',signal);
process.on('SIGINT',signal);

async function main() {
  if (env.BRANCH_OPERATIONS_ENABLED === "true") await verifyBranchReadiness(db.$client, env.PRIVATE_MEDIA_ENABLED === "true");
  if (env.PRIVATE_MEDIA_ENABLED === "true") {
    await verifyPrivateCanary(createR2Store({ accountId: env.R2_ACCOUNT_ID!, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! }), env.R2_CANARY_KEY!, env.R2_CANARY_BYTES!, env.R2_CANARY_SHA256!);
  }
  const port = env.PORT;
  console.log(`Server is running on port http://localhost:${port}`);
  const server=serve({ fetch: app.fetch, port });
  const stopWorker=startNotificationWorker();
  const drain=createGracefulShutdown({drain:processDrain,stopWorker,timeoutMs:env.SHUTDOWN_DRAIN_TIMEOUT_MS,close:()=>new Promise(resolve=>server.close(error=>resolve(!error)))});
  beginShutdown=async()=>{
    const clean=await drain();
    if(!clean)console.error('Shutdown drain incomplete; reconcile in-flight work.');
    process.exit(clean?0:1);
  };
}
void main().catch(() => { console.error('Server startup verification failed.'); process.exitCode = 1; });
