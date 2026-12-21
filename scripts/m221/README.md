# Milestone 22.1.1 acceptance

Run from the repository root with Node 24+, Docker Compose, Chrome, and the local app and monitoring images referenced in [compose.yml](compose.yml). The acceptance stack uses fixed disposable credentials, loopback ports and a PostgreSQL volume owned by its Compose project. Alertmanager uses its fixture bearer token and the payment simulator sends logs to Alloy over local syslog. Only the acceptance worker uses the injected mock provider. Its network is internal and its container receives no provider credentials.

Build the current backend Prisma client and frontend assets before starting the stack. The acceptance services mount these files and the current source into the local app images.

~~~powershell
$env:DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/pipeline_test'
$env:DIRECT_URL = $env:DATABASE_URL
$env:COMPOSE_DISABLE_ENV_FILE = 'true'
$project = 'm221accept-local'
$compose = @('compose', '-p', $project, '-f', 'scripts/m221/compose.yml')
npm --prefix apps/incident-ingestion run prisma:build
npm --prefix apps/dashboard run build
node --test --test-isolation=none scripts/m221/mock-result.test.mjs
docker @compose config --quiet
~~~

Use a fresh project name beginning with `m221accept` for additional runs. Keep that name consistent in `prepare.ps1` and the Compose commands. The setup script checks the target and empty schema, applies the checked-in migrations in order, seeds an older incident before the pipeline migration, and installs disposable audit triggers.

~~~powershell
& scripts/m221/prepare.ps1 -Project $project
$env:M221_MODE = 'mock'
docker @compose up -d --no-build --scale incident-context-worker=2
node scripts/m221/traffic.mjs
~~~

The traffic runner verifies the initial simulator baseline, warms up with healthy payments, enables the error fault, and waits for the dashboard to report a completed recommendation. It restores the fault in a finally block, then waits for the actual Prometheus alert and persisted incident to resolve before stopping healthy traffic. Run the remaining cases after the traffic runner exits successfully.

~~~powershell
docker @compose exec -T --index 1 incident-context-worker node /app/acceptance/evidence.mjs
docker @compose exec -T --index 1 -e ALERTMANAGER_WEBHOOK_TOKEN=m222_local_acceptance_webhook_fixture incident-context-worker node /app/acceptance/replay.mjs
$env:ALERTMANAGER_WEBHOOK_TOKEN = 'm222_local_acceptance_webhook_fixture'
node scripts/m221/scenarios.mjs historical
Remove-Item Env:ALERTMANAGER_WEBHOOK_TOKEN
node scripts/m221/scenarios.mjs capacity
docker @compose restart incident-context-worker
node scripts/m221/scenarios.mjs quota
$env:M221_MODE = 'disabled'
docker @compose up -d --no-build --force-recreate --scale incident-context-worker=2 incident-context-worker
node scripts/m221/scenarios.mjs disabled
Get-Content -Raw scripts/m221/audit.sql | docker @compose exec -T postgres psql -X -U postgres -d m221_pipeline -v assert_final=1
~~~

The capacity, quota and disabled cases post synthetic alerts to the isolated Alertmanager. The primary case exercises the actual Prometheus rule. The replay verifies duplicate resolved deliveries and reprocesses the same retained BullMQ job. The audit records the database transaction identifiers observed at successor insertion before workers claim the new row.

Capture the completed, disabled and quota-deferred dashboard states using the incident IDs printed by the runners.

~~~powershell
node apps/dashboard/m221-screenshots.mjs --origin http://127.0.0.1:15173 --output docs/screenshots/milestone-22-1-1 --success <primary-id> --disabled <disabled-id> --quota <quota-id>
docker @compose stop incident-context-worker
~~~

The PostgreSQL and Redis volumes retain the records and job metadata. The read-only dashboard remains available on loopback port 15173 while ingestion, the dashboard and PostgreSQL are running.
