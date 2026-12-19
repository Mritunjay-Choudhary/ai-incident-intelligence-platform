# AI incident intelligence platform

## Read-only incident dashboard

Use Node 24+ with an existing Milestone 20 database. The ingestion service reads its normal `apps/incident-ingestion/.env` settings, including Neon URLs. The dashboard needs no database settings or migrations. Leave the dashboard token unset to disable access. Keep local ports private and use a trusted development machine.

From the repository root in PowerShell, generate a fresh token and start the optional Compose profile. The existing Compose environment files must be present. This starts only ingestion and the dashboard.

```powershell
$env:DASHBOARD_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
docker compose --profile dashboard config --quiet
docker compose --profile dashboard up -d --build incident-ingestion dashboard
```

Open [Signal on localhost](http://127.0.0.1:5173). The proxy attaches the token server-side. Any process with access to this loopback port can read the dashboard. Do not publish the port, tunnel it or run Vite on a public interface. The Compose network must also be trusted. This is a development boundary without user accounts.

For local development without Compose, start both processes from the same shell so they inherit the same token. Use the same working directory as above. If another service uses port 3002, set both `PORT` and `DASHBOARD_API_PORT` in this shell to an unused local port.

```powershell
$env:DASHBOARD_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
npm --prefix apps/incident-ingestion ci
npm --prefix apps/dashboard ci
Start-Process npm.cmd -ArgumentList '--prefix','apps/incident-ingestion','run','dev'
npm --prefix apps/dashboard run dev
```

Open the overview, select an incident, then choose a snapshot or historical analysis. Expand an evidence ID to inspect its source. The remediation, execution and audit views only read existing records. Creating reports or changing simulator state still requires separate operator workflows. [API, limits and data semantics](docs/ARCHITECTURE.md#read-only-dashboard)

Run checks from the repository root. Use a separate shell with local placeholders for the backend suite. Dashboard fixtures always use fresh in-memory PostgreSQL.

```powershell
$env:DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/dashboard_test'
$env:DIRECT_URL = $env:DATABASE_URL
$env:M20_TEST_DATABASE_URL = ''
npm --prefix apps/incident-ingestion test
npm --prefix apps/dashboard run typecheck
npm --prefix apps/dashboard test
npm --prefix apps/dashboard run build
```

To serve the built assets locally with the same proxy, run `npm --prefix apps/dashboard run preview` in place of the dev server with the matching dashboard token.

## Human-approved simulator remediation

Run these commands from `apps/incident-ingestion`. Use Node 24 or later. The CLI reads and writes separate execution records. The plan and recommendation continue to show `executionAllowed: false`.

| Command | Purpose |
| --- | --- |
| `npm run remediate -- request <planUuid> <action> <operator>` | Request a disable for the exact active fault revision. Returns the execution ID, review digest, bound target and expiry. |
| `npm run remediate -- status <executionId>` | Read the execution and latest 50 audit events. `approvalExpired` is calculated at inspection time. |
| `npm run remediate -- approve <executionId> <approvalDigest> <operator>` | Approve the displayed binding before expiry. The simulator owner should verify the live symptom, the affected simulator and the intended fault setting first. |
| `npm run remediate -- reject <executionId> <operator>` | Decline a request or revoke an approval before the dispatch reservation. |
| `npm run remediate -- execute <executionId> <operator>` | Attempt one dispatch after the eligibility, approval and live-symptom checks. Read the returned state to determine the outcome. |
| `npm run remediate -- reconcile <executionId> <operator>` | Inspect the simulator and Prometheus and record the observations. A crashed reservation is eligible after the dispatch deadline and clock-skew allowance. |

The allowed action values are `PROPOSE_DISABLE_SIMULATED_ERROR` and `PROPOSE_DISABLE_SIMULATED_LATENCY`. Operator identifiers are development attestations using letters, digits, period, underscore, at sign or hyphen, up to 64 characters and starting with a letter or digit. Command output is JSON with state and observation fields. Exit code 2 indicates invalid arguments. Exit code 1 indicates a command error or a blocked, expired or uncertain result from a command other than status.

The CLI defaults to the `local` profile with fixed loopback addresses on ports 5001 and 9090. The `compose` profile uses `payment-service:5001` and `prometheus:9090` from inside the Compose network. Set a matching `PAYMENT_REMEDIATION_TOKEN` in the CLI environment and the simulator's ignored `.env`. Use a distinct `PAYMENT_FAULT_ADMIN_TOKEN` in the simulator for manual fault setup. Both token formats accept 32–128 base64url characters. Keep this HTTP control on an isolated development network. [Architecture and state transitions](docs/ARCHITECTURE.md#human-approved-simulator-remediation)

### Local migration and database verification

The following creates a disposable PostgreSQL instance. Use a fresh instance for each native verification run, including runs that intentionally leave a reservation uncertain. The migration URL is the named loopback test database.

```powershell
docker run --rm --detach --name m20-remediation-db --publish 127.0.0.1:55432:5432 --env POSTGRES_PASSWORD=m20-local-only --env POSTGRES_DB=m20_remediation_test postgres:17-alpine
docker exec m20-remediation-db pg_isready -U postgres -d m20_remediation_test
Set-Location apps/incident-ingestion
$env:DATABASE_URL = 'postgresql://postgres:m20-local-only@127.0.0.1:55432/m20_remediation_test'
$env:DIRECT_URL = $env:DATABASE_URL
npm run prisma:migrate:deploy
npm run prisma:build
$env:M20_TEST_DATABASE_URL = $env:DATABASE_URL
node --test --test-isolation=none test/remediationExecution.test.js
```

Run `pg_isready` again if the container is still starting. The migration command applies all pending migrations to the configured disposable database. The execution migration adds tables, foreign keys, constraints, the active-target index and audit triggers. To run the full suite with in-memory PostgreSQL and mock backends, clear the native test URL and run `npm test`.

### Manual CLI acceptance

Use an isolated payment simulator with the new fault-control routes and the existing Prometheus payment-service scrape. Apply the migrations to a fresh disposable database for this exercise. Prepare a completed RCA fixture linking a firing payment incident to fresh, same-route corroboration for the configured fault. The fault must have been enabled before the cited observations. Keep sending payment requests during the exercise so that the one-minute pre- and post-action windows contain measurable traffic. A prepared RCA avoids provider calls. The automated tests supply equivalent fixtures and mock the simulator and Prometheus.

From the ingestion app, set the matching scoped credential, and use a fresh RCA UUID from that database. The following example is for the simulated error fault.

```powershell
$env:REMEDIATION_TARGET_PROFILE = 'local'
$env:REMEDIATION_EXECUTION_ENABLED = 'false'
$env:PAYMENT_REMEDIATION_TOKEN = Read-Host 'Scoped simulator token' -MaskInput
$rcaId = Read-Host 'Prepared local RCA UUID'
$plan = npm run recommend -- $rcaId | Where-Object { $_ -match '^\{' } | ConvertFrom-Json
$request = npm run remediate -- request $plan.planId PROPOSE_DISABLE_SIMULATED_ERROR local.requester | Where-Object { $_ -match '^\{' } | ConvertFrom-Json
npm run remediate -- status $request.id
```

After the simulator owner reviews the status and confirms the intended disable, run these commands to exercise approval, dispatch and observation.

```powershell
npm run remediate -- approve $request.id $request.approvalDigest local.owner
$env:REMEDIATION_EXECUTION_ENABLED = 'true'
npm run remediate -- execute $request.id local.executor
npm run remediate -- status $request.id
Start-Sleep -Seconds 70
npm run remediate -- reconcile $request.id local.observer
$env:REMEDIATION_EXECUTION_ENABLED = 'false'
```

Expect `APPLIED` with `outcome.application=CONFIRMED` after an exact simulator readback. The first recovery observation can be `PENDING_WINDOW`. Reconciliation reports `SYMPTOM_BELOW_THRESHOLD` after a fresh, traffic-backed window meets policy, or a specific unverified status. Repeating execute for the same ID returns its current state. To exercise rejection instead, run `npm run remediate -- reject $request.id local.owner` before dispatch on a fresh request and confirm `REJECTED` through status. Use PowerShell 7 for masked token input.
