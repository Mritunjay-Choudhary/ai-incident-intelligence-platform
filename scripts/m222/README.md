# Milestone 22.2 native verification

Run this from the repository root with Node 24+, Docker Compose, and installed ingestion dependencies. Build the ingestion image if running the Linux container signal test.

```powershell
$env:DIRECT_URL = 'postgresql://placeholder:placeholder@127.0.0.1:1/placeholder'
$env:COMPOSE_DISABLE_ENV_FILE = 'true'
npm --prefix apps/incident-ingestion run prisma:build
docker build -t ai-incident-intelligence-platform-incident-ingestion:latest apps/incident-ingestion
node scripts/m222/reliability.mjs --container-signal
```

Omit `--container-signal` to run the PostgreSQL and Redis tests without the application image. Each run creates its own `m222-*` Compose project with random loopback ports and a disposable PostgreSQL 17 server. It checks the port bindings and database name, runs the migrations, and compares the migrated database to the Prisma schema. In a second database on the same isolated server, it deploys through the migration immediately before recovery and seeds representative legacy records. It forces a lock timeout to verify both schema changes roll back together, then applies the pending migration and checks preserved values, new defaults, and zero schema drift. Redis runs without persistence in this project so a restart exercises actual queue loss. The script stops the test containers and retains the named PostgreSQL volume for inspection.

The script stops PostgreSQL and Redis through Docker and kills selected worker processes at known transaction boundaries. It advances persisted lease deadlines to exercise recovery quickly. Collector responses and the RCA provider are local fixtures. On Windows, the host-worker drain check emits the signal through Node IPC. The optional container check verifies actual Linux SIGTERM delivery to the worker's normal entry point. The suite checks that remediation execution rows stay at zero. [Scenario results](../../docs/PROJECT_PROGRESS.md#milestone-222--production-reliability-and-failure-recovery)

## Live alert-to-recommendation smoke test

Use a fresh project name beginning with `m221accept`, the local images from the [acceptance stack](../m221/README.md), and a current private dashboard build. Alertmanager sends a fixture bearer token to production-mode ingestion. The worker runs on the Compose project's internal network with an in-process RCA fixture and no external provider credentials.

```powershell
$env:COMPOSE_DISABLE_ENV_FILE = 'true'
$env:M221_MODE = 'mock'
$project = 'm221accept226-local'
$compose = @('compose', '-p', $project, '-f', 'scripts/m221/compose.yml')
& scripts/m221/prepare.ps1 -Project $project
docker @compose config --quiet
docker @compose up -d --no-build --scale incident-context-worker=2 --wait
node scripts/m221/traffic.mjs
docker @compose exec -T incident-context-worker node /app/acceptance/evidence.mjs
docker @compose exec -T -e ALERTMANAGER_WEBHOOK_TOKEN=m222_local_acceptance_webhook_fixture incident-context-worker node /app/acceptance/replay.mjs
docker @compose down
```

The traffic runner exercises the simulator, the checked-in Prometheus alert, Alertmanager, and dashboard pipeline status. The evidence check verifies positive 5xx samples, payment error logs and error spans, finalized evidence, a validated RCA and recommendation, and zero automation executions. The replay verifies append-only resolved alerts, deterministic job identity, and stable pipeline artifacts across authenticated duplicate delivery. Compose retains the fixture volumes when stopped.
