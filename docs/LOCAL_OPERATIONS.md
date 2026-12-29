# Private operations

Run these commands from the repository root unless a step specifies an app directory. Use an isolated stack and database for acceptance.

## Automated incident intelligence

In Compose, Alertmanager sends firing and resolved notifications to ingestion. For newly created incidents, the worker collects evidence and runs deterministic analysis when collection reaches its final outcome. The dashboard's Evidence tab shows the recorded collection outcome and each processing stage. Historical incidents and manual results remain accessible.

External RCA is disabled by default. To authorize it for a deployment, give the worker `AUTO_RCA_ENABLED=true`, the approved `RCA_PROVIDER`, its pinned model setting and its server-side key. In Compose, put these in the ignored root `.env.auto-rca`, which only the worker loads. `AUTO_RCA_DAILY_REQUEST_LIMIT` defaults to 12 HTTP attempts reserved per UTC admission day and `AUTO_RCA_CONCURRENCY` defaults to one in-flight automatic RCA across workers. The worker reserves the configured maximum attempts before dispatch. A validated RCA can produce a recommendation. Requests, approvals and execution still require the existing human workflow. [Environment settings](../apps/incident-ingestion/.env.example)

To run the existing workflows manually from `apps/incident-ingestion`, use `npm run analyze -- <collectionId>`, `npm run rca -- <analysisId>` and `npm run recommend -- <rcaId>`. [Local acceptance checks](PROJECT_PROGRESS.md#milestone-221--automated-incident-intelligence)

The Milestone 22.1.1 acceptance stack uses the real Prometheus rule and a local mock RCA provider. [Run the isolated stack](../scripts/m221/README.md) or [review the live results](acceptance/milestone-22-1-1.md).

## Production reliability

Milestone 22.2 bounds collection repairs and processing retries in PostgreSQL. The Evidence tab shows persisted progress and sanitized failure details. Worker health and metrics are available on private port 3003 and scraped by Compose Prometheus. [Worker operation](ARCHITECTURE.md#worker-operation-and-recovery)

Pause alert intake and drain the old API and workers before applying the additive `20261221180000_harden_pipeline_recovery` migration. Apply it through the private direct database connection in an approved maintenance window, then start the hardened API and workers and resume alert intake. The migration adds defaulted and nullable columns in one transaction. [Verification and migration status](PROJECT_PROGRESS.md#milestone-2226--final-reliability-acceptance)

From a trusted shell in `apps/incident-ingestion`, use one of these after checking the durable failure code and attempt count. `Outbox.attemptCount` records initial dispatch attempts and `IncidentPipelineStage.attempts` records lifetime stage claims.

| Command | Guarded operation |
| --- | --- |
| `npm run recover -- collection <collectionId> <dispatchAttempts>` | Grant one extra initial publication after `context_dispatch_exhausted` when Redis confirms the job is absent and there is no evidence snapshot, claim or prior recovery. |
| `npm run recover -- stage <stageId> <attempts>` | Reopen an exhausted analysis or recommendation once. Requires `stage_retries_exhausted` and an absent result and claim. |

The commands schedule work and return exit code 1 when a guard fails or a dependency is unavailable. Provider uncertainty and remediation effects stay under the existing review and reconciliation workflow. [Run the disposable native recovery suite](../scripts/m222/README.md)

## Read-only incident dashboard

Use Node 24+ and an ingestion database with the current migrations. The ingestion service reads its normal `apps/incident-ingestion/.env` settings, including Neon URLs. The dashboard uses the ingestion API and needs no database credentials. Leave the dashboard token unset to disable access. Keep local ports private and use a trusted development machine.

From the repository root in PowerShell, configure the local Compose secrets and shared dashboard token, then start the optional profile. The ingestion and simulator environment files must be present. Alloy starts alongside the two services to receive their logs.

```powershell
node scripts/configure-local-security.mjs
node scripts/configure-dashboard.mjs
docker compose --profile dashboard config --quiet
docker compose --profile dashboard up -d --build incident-ingestion dashboard
```

The setup command keeps a valid `DASHBOARD_TOKEN` in the ignored root `.env`. If it is missing or blank, the command copies only that setting from `apps/dashboard/.env` or generates a random token. Use a dedicated dashboard credential. Compose interpolates the shell first, then the root `.env`. It does not read the dashboard app's file directly. Clear any stale shell override before starting Compose. To disable access, clear the root setting and any shell override, then recreate both services without rerunning setup.

If the dashboard reports missing configuration (503) or denied access (403), check the shared setting and run the Compose `up` command above for **both** services. Restarting existing containers keeps their old environment. A 502 indicates an upstream connectivity or response problem. Use `docker compose --profile dashboard config --quiet` to avoid printing credentials.

Open [Signal on localhost](http://127.0.0.1:5173). The proxy attaches the token server-side. In the default mode without accounts, any process with access to this loopback port can read dashboard projections. Do not publish the port, tunnel it or run Vite on a public interface. Keep the Compose network and other services on the host private and trusted.

For local development without Compose, start both processes from the same shell so they inherit the same token. Use the same working directory as above. If another service uses port 3002, set both `PORT` and `DASHBOARD_API_PORT` in this shell to an unused local port.

```powershell
$env:DASHBOARD_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
npm --prefix apps/incident-ingestion ci
npm --prefix apps/dashboard ci
Start-Process npm.cmd -ArgumentList '--prefix','apps/incident-ingestion','run','dev'
npm --prefix apps/dashboard run dev
```

Open the overview and select an incident. The evidence tabs show stored snapshots, and AI analysis shows pipeline status and historical analyses. Expand an evidence ID to inspect its source. The remediation, execution and audit views read existing records by default. [API, limits and data semantics](ARCHITECTURE.md#connected-dashboard)

## Authenticated dashboard management

Use a trusted local machine with Node 24+, a current Docker Compose and a loopback browser such as Chrome. **Use a disposable incident database and isolated simulator for acceptance.** Enabling management can write execution and audit rows on the ingestion database.

1. Configure the shared server token as above. From the repository root, run the following command in a terminal. Replace the example names with distinct local identities. Each person should use a unique password and control only their own account.

   ```powershell
   node scripts/dashboard-users.mjs observer:viewer responder:operator reviewer:approver
   ```

   The prompts hide input. Names start with a lowercase letter and contain up to 32 lowercase letters, digits, periods, underscores or hyphens. Passwords take 12–128 UTF-8 bytes. The helper writes salts and scrypt hashes to the ignored root `.env.dashboard-users` and refuses to overwrite it. Restrict file access to the local owner. To rotate accounts, move the file to secure storage, generate a replacement and recreate ingestion. Keep the existing file in place until ready to replace it. Anonymous loopback reads require an explicit `DASHBOARD_ALLOW_ANONYMOUS_READS=true` setting and disabled mutations.

2. Recreate ingestion and the dashboard with the Compose command above. Configured accounts require sign-in even for viewing. Sessions last 30 minutes and end on logout or ingestion restart. Test the viewer before enabling any writes.

3. To allow requests, decisions and reconciliation, set `DASHBOARD_MUTATIONS_ENABLED=true` in the ignored root `.env`. Set `DASHBOARD_PAYMENT_TOKEN` there to match the isolated simulator's scoped `PAYMENT_REMEDIATION_TOKEN`. Keep the dashboard bearer, scoped token and simulator admin token distinct. Compose uses the `compose` target profile. Only enable dispatch by setting `REMEDIATION_EXECUTION_ENABLED=true` after confirming the database, simulator and Prometheus targets. Recreate ingestion after changes. Keep both switches false for read-only use.

4. An **operator** opens Remediation and requests a current conditional correction. An independent **approver** opens Executions → Review execution, checks the digest, target, simulator instance, revision, policy, expiry, risk and linked evidence, then approves or rejects. Approval never dispatches. An **operator** must select Execute and confirm the exact change. A **viewer** can inspect the same details and audit without changing state.

5. For an unknown outcome, refresh the execution and inspect its audit. Use Reconcile to check the original receipt and payment observations without sending the change again. An active reservation must pass its dispatch deadline and clock allowance first. Applied state and payment recovery are separate. Rejected, blocked and expired requests are terminal.

For host development, load the account file **only into ingestion**. From `apps/incident-ingestion`, run `npm run prisma:build` then `node --env-file=../../.env.dashboard-users src/index.js` with the shared dashboard token and existing database settings. Use `PAYMENT_REMEDIATION_TOKEN`, `REMEDIATION_TARGET_PROFILE=local` and the two switches in that process for isolated management. Start Vite separately with the shared dashboard token. Keep credentials out of `VITE_*`, command arguments and browser storage. [Security boundaries and API](ARCHITECTURE.md#dashboard-sessions-and-management)

### Dashboard checks

Run checks from the repository root. Use a separate shell with local placeholders for the backend suite. Dashboard fixtures always use fresh in-memory PostgreSQL.

```powershell
$env:DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/dashboard_test'
$env:DIRECT_URL = $env:DATABASE_URL
$env:M20_TEST_DATABASE_URL = ''
npm --prefix apps/incident-ingestion test
node --test --test-isolation=none scripts/configure-dashboard.test.mjs
npm --prefix apps/dashboard run typecheck
npm --prefix apps/dashboard test
npm --prefix apps/dashboard run build
npm --prefix apps/dashboard run test:browser
```

The browser check uses installed Chrome (or set `DASHBOARD_BROWSER=msedge` for Edge), the built client, temporary loopback ports, in-memory PostgreSQL and a simulated controller. Run both package installs and the backend Prisma build first. To serve the built assets locally with the same proxy, run `npm --prefix apps/dashboard run preview` in place of the dev server with the matching dashboard token.

## Human-approved simulator remediation

Run these commands from `apps/incident-ingestion`. Use Node 24 or later. The CLI and dashboard share execution records. The plan and recommendation continue to show `executionAllowed: false`. Requester and approver names must differ even on the CLI. The CLI accepts self-asserted identifiers, so restrict shell and database access to trusted users.

| Command | Purpose |
| --- | --- |
| `npm run remediate -- request <planUuid> <action> <operator>` | Request a disable for the exact active fault revision. Returns the execution ID, review digest, bound target and expiry. |
| `npm run remediate -- status <executionId>` | Read the execution and latest 50 audit events. `approvalExpired` is calculated at inspection time. |
| `npm run remediate -- approve <executionId> <approvalDigest> <operator>` | Approve the displayed binding before expiry. The simulator owner should verify the live symptom, the affected simulator and the intended fault setting first. |
| `npm run remediate -- reject <executionId> <operator>` | Decline a request or revoke an approval before the dispatch reservation. |
| `npm run remediate -- execute <executionId> <operator>` | Attempt one dispatch after the eligibility, approval and live-symptom checks. Read the returned state to determine the outcome. |
| `npm run remediate -- reconcile <executionId> <operator>` | Inspect the simulator and Prometheus and record the observations. A crashed reservation is eligible after the dispatch deadline and clock-skew allowance. |

The allowed action values are `PROPOSE_DISABLE_SIMULATED_ERROR` and `PROPOSE_DISABLE_SIMULATED_LATENCY`. Operator identifiers are development attestations using letters, digits, period, underscore, at sign or hyphen, up to 64 characters and starting with a letter or digit. Command output is JSON with state and observation fields. Exit code 2 indicates invalid arguments. Exit code 1 indicates a command error or a blocked, expired or uncertain result from a command other than status.

The CLI defaults to the `local` profile with fixed loopback addresses on ports 5001 and 9090. The `compose` profile uses `payment-service:5001` and `prometheus:9090` from inside the Compose network. Set a matching `PAYMENT_REMEDIATION_TOKEN` in the CLI environment and the simulator's ignored `.env`. Use a distinct `PAYMENT_FAULT_ADMIN_TOKEN` in the simulator for manual fault setup. Both token formats accept 32–128 base64url characters. Keep this HTTP control on an isolated development network. [Architecture and state transitions](ARCHITECTURE.md#human-approved-simulator-remediation)

### Local migration and database verification

The following creates a disposable PostgreSQL instance. Use a fresh instance for each native verification run, including runs that intentionally leave a reservation uncertain. The migration URL is the named loopback test database.

```powershell
docker run --rm --detach --name m20-remediation-db --tmpfs /var/lib/postgresql/data --publish 127.0.0.1:55432:5432 --env POSTGRES_PASSWORD=m20-local-only --env POSTGRES_DB=m20_remediation_test pgvector/pgvector:pg17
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

The [memory foundation](ARCHITECTURE.md#verified-incident-memory) requires pgvector during migration. Native tests enable capture only on their injected controllers. For manual private verification set `INCIDENT_MEMORY_ENABLED=true` before execution and reconciliation. Check for one memory per execution and schema version and one PENDING embedding after successful traffic verification. The default is off.

### Memory release recovery

Before deployment, verify the direct and pooled targets, TLS identities, migration ledger, extension and absence of active writers. Save an encrypted recovery point outside Git. Compare canonical hashes of all original columns by table after deployment, along with Prisma status and the schema diff. [24.6 verification](acceptance/milestone-24-6.md)

To disable memory, set `INCIDENT_MEMORY_ENABLED=false` in both private environment files, pause host embedding batches and replace the ingestion and context worker processes with the updated configuration. Leave automatic RCA off unless separately authorized. Inspect in-flight reservations and uncertain executions before retrying. Preserve all audit records and queued embeddings.

The 24.6 snapshot under `%LOCALAPPDATA%\Signal\Recovery` is a gzip JSON archive protected with Windows DPAPI for the creating account. Keep the account recovery material secure. To rehearse recovery, use that account to unprotect the bytes with `ProtectedData.Unprotect` and `CurrentUser`, then decompress in private storage. Provision an empty isolated PostgreSQL database with pgvector. Use the archived migration SQL in order through 24.1 with Prisma. Retain the archived migration ledger for comparison. Load the application tables in foreign-key order using the archived column lists and bound values, preserving SQL nulls and text representations. Check sequence state, row counts and hashes against the manifest. Reapply later reviewed migrations only after verification. A production cutover requires a separate review. Never overwrite the original database or replay historical approvals.

### Local memory operations

The [memory-assisted RCA worker](ARCHITECTURE.md#memory-assisted-rca) is off by default. Upgrade the database through `20261228200000_pipeline_memory_rca` and replace all old workers before enabling retrieval. Keep the same trusted `REMEDIATION_TARGET_PROFILE` on the worker and the execution service. Compose uses `compose` and reads `INCIDENT_MEMORY_ENABLED` from the root environment for both services. Standalone processes default to `local`. Capture can run with automatic RCA off.

Enable worker retrieval only where standard automatic RCA is already authorized. Both `INCIDENT_MEMORY_ENABLED=true` and `AUTO_RCA_ENABLED=true` are required. Similar and unmatched incidents can incur provider charges. Setting the memory flag to false restores direct RCA for new analyses. Admitted calls still reconcile under the original identity. The stock Compose worker uses fingerprints and full-text search without the optional local encoder.

For offline pipeline checks, use the [disposable database setup](#local-migration-and-database-verification) and run `node --test --test-isolation=none test/remediationExecution.test.js test/memoryPrompt.test.js` from the ingestion app after building Prisma. The fixtures use mock RCA, simulator and monitoring providers. They need no provider credentials.

Use Node 24 and the private host running the ingestion CLI. The optional runtime is separate from the ingestion installation and Docker build. From `apps/incident-ingestion` run the following once to install the pinned package and explicitly provision the local weights.

```powershell
npm --prefix local-embeddings ci --ignore-scripts
npm --prefix local-embeddings run provision
npm --prefix local-embeddings run verify
```

Only installation and provisioning need network access to the registry and model repository. Protect the provisioned files from modification. [Runtime, licenses and offline transfer](../apps/incident-ingestion/local-embeddings/README.md)

For disposable acceptance, use a fresh instance from [local database verification](#local-migration-and-database-verification). After setting the loopback URLs and applying the migrations there, run the following **instead of** the original native test command. The fixture creates synthetic incidents, exercises both authorized simulator corrections with mock telemetry and runs real inference locally. Use a fresh database for each run. With the optional model already provisioned, the evaluation requires no downloads, external inference, provider keys or live simulator.

```powershell
$env:MEMORY_EVALUATE = 'true'
node --test --test-isolation=none test/remediationExecution.test.js
Remove-Item Env:MEMORY_EVALUATE
```

To include the evaluation in the full ingestion regression, substitute `npm test` for the Node command above. For the optional access-control smoke test, first prepare the [separate demo database](../deployment/demo/README.md#disposable-postgresql-verification) and set its loopback port. The output includes `Corpus embedding`, `Independent evaluation` and `Lifecycle evaluation` summaries. [Measurement boundaries and results](acceptance/milestone-24-4.md)

For a migrated private database, set `INCIDENT_MEMORY_ENABLED=true` on the trusted host and select the same `REMEDIATION_TARGET_PROFILE` used at capture. Use `npm run memory -- embed` to handle up to eight due jobs. Repeat to drain additional work or retry after the backoff or lease expires. If the model is unavailable, restore the verified installation before polling again. No service starts an embedding loop automatically.

Use `npm run memory -- search <evidenceAnalysisId>` with a current evidence analysis UUID. The CLI derives terms from the evidence. The internal [search function](../apps/incident-ingestion/src/memory/retrieval.js) also accepts a bounded, non-sensitive symptom description for evaluation. Search never changes the incident, execution or RCA. A missing model permits fingerprint and lexical search. Check the returned vector status and request ID for diagnostics. Unavailable database operations return no usable matches. [Eligibility and scoring](ARCHITECTURE.md#local-embeddings-and-hybrid-retrieval)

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
