# Cutover maintenance mode

`CUTOVER_MAINTENANCE_MODE=true` is read at process startup. That instance rejects HTTP requests with 503 except exact `GET` and `HEAD` requests to `/health`. It does not start the notification worker, and its direct notification and image dispatchers refuse new claims. The OpenWA adapters also refuse sends. Invalid values fail startup; the default is `false`.

The health response is **liveness only** and carries `X-Laundrio-Maintenance: active` and `Cache-Control: no-store`. A load balancer that checks only its 200 status may still route traffic to this instance; configure routing or a separate readiness check accordingly. When private media is enabled, startup still performs its read-only R2 canary GET before the server starts.

This process-local setting is not a database lock, distributed fence, live switch, or drain. It does not stop older instances, external writers or commands, or work already in flight. Before a cutover, independently fence and drain every writer and sender, reconcile `sending` and `unknown` provider outcomes, and verify the snapshot and restore. Do not replay uncertain messages. Disabling the flag requires a controlled restart after reconciliation; it does not itself authorize migration or deployment.
