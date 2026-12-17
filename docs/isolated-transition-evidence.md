# Isolated image transition and recovery rehearsal

On 17 December 2026, `python3 scripts/verify_isolated_transition.py` tested a local synthetic transition between existing image `sha256:a7832651fa1801f2dd2e1840ca046029d30dbec667ac974a15a0ee3b86e93213` and the drain candidate `sha256:2e25613e989c6ee5c6aa544a8bd221109be47bab4cca389e2dccb67ad5132648`. The first is a local older candidate; its identity does not establish which image currently runs in production.

Both uniquely created containers ran without networking and used only a synthetic SQLite fixture mounted read-only. The script confirmed image IDs and mount properties, checked the fixture hash after each phase, and removed only the containers it created. The older container stopped with exit code 143; this is not evidence of graceful drainage. In the new container, `/health` returned 200 with `X-Laundrio-Maintenance: active` and an invalid login POST returned 503. The new container stopped with exit code 0. The same old container was then restarted and its health endpoint responded; the synthetic SQLite file's hash remained unchanged.

This verifies limited container liveness and recovery mechanics with dummy data. It does not test real production rollback, database migration, externally accessible ingress, provider queues, an in-flight sender, or actual customer data. The test does not authorize a live cutover.
