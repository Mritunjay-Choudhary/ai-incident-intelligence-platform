# Project progress

## Implemented and verified

| Area | Implemented milestone | Automated coverage |
| --- | --- | --- |
| Simulator and telemetry | Payment faults, health and readiness, request metrics, correlated logs and traces. Compose configures Prometheus, Alertmanager, Alloy, Loki, Jaeger, and Grafana. | Compose configuration validation. No simulator or live telemetry tests in the repository. |
| Incident ingestion | v4 webhook, alert event history, fingerprint lifecycle ordering, incident grouping and resolution, database health checks. | In-memory Prisma tests exercise lifecycle, truncation, shared alerts, repeated deliveries, the initial collection marker, and conflict retries. Database tests exercise pool settings and shutdown. The HTTP route has no direct automated test. |
| Context dispatch | Transactional Outbox, token-based leasing, Redis enqueue, deterministic BullMQ jobs and worker startup. | Substitute queue/Prisma tests exercise enqueue outcomes, stable IDs, dispatcher error redaction, and job processing. Real PostgreSQL locks and Redis recovery remain unverified by this suite. |
| Milestone 16 context collection | A durable shared window, concurrent Prometheus, Loki, and Jaeger queries, evidence-preserving merges, and bounded BullMQ retries. | Collector and worker tests exercise successful, empty, and malformed results, correlation IDs, caps, timeout, partial and total failures, retry, duplicate jobs, legacy snapshots, and overlapping worker attempts. |
| Milestone 17 evidence processing | On-demand deterministic analysis of a collection, cross-source associations, revision-checked evidence pointers and a bounded AI context. | Pure analyzer tests, integrated fixtures, reference verification and persistence substitutes. Live versioned persistence and repeat execution passed. |

Milestone 16 verification ran the focused collector and worker tests, the full `npm test` suite, Prisma schema validation and client build, and `docker compose config --quiet`. Loki compatibility was checked against the range API documentation and Alloy labels. Jaeger compatibility was checked against the pinned 2.14.1 query parser, response converter, and in-memory storage implementation. Milestone 16 uses the existing `IncidentContext` migration.

### Milestone 16 live verification

Reported Milestone 16 acceptance passed 67 automated tests, live multi-source collection, log-to-trace correlation, duplicate notification prevention for initial collection, automatic partial-failure recovery on attempt 3, immutable-window and SHA-256 evidence-preservation checks, and all 15 PostgreSQL concurrency checks across three rounds. These live results predate Milestone 17. Duplicate alert events remain append-only.

Live checks used the local Docker Compose stack and the authorized Neon development database with synthetic records.

- **Phase 1 — baseline collection passed.** Prometheus, Loki, and Jaeger responded, and all three collectors returned `SUCCESS` for the test window. Loki returned 20 entries matching the synthetic request IDs during retry preflight.
- **Phase 2 — automatic recovery passed on repeat.** With Loki stopped, the worker persisted a `PARTIAL` snapshot with metrics and traces `SUCCESS` and logs `FAILED`. Loki was restarted after the partial snapshot was captured and took about 16 seconds to report ready. BullMQ retried only logs, with 2-second and 4-second delays, and completed on attempt 3 of 5. The final snapshot was `COMPLETE` with all sources `SUCCESS`, one row for the collection ID, the same window, and unchanged metrics and traces SHA-256 hashes. The harness deadline elapsed while attempt 3 was active, and the database observer subsequently captured completion. The first outage run also recovered, with both Loki and Jaeger failing on its first attempt. A separate preflight encountered a transient Neon connection failure.
- **Phase 3 — concurrent persistence passed all 15 checks across three rounds.** Concurrent reservations retained the winning window. Complementary writes merged without lost updates, and incoming `FAILED` or `EMPTY` results preserved successful evidence, hashes, and error metadata. PostgreSQL reported distinct `READ COMMITTED` transactions and confirmed nine blocking relationships through `pg_blocking_pids()` and `pg_locks`, at the competing `INSERT` and `SELECT … FOR NO KEY UPDATE` statements. Rollback released the lock, discarded the uncommitted evidence, and allowed the waiting write to commit. A final read-only audit found six synthetic collections with one `IncidentContext` row each, all `COMPLETE` with three `SUCCESS` sources, null source errors, and evidence windows matching the reserved windows.

Live coverage included bounded two-writer contention and BullMQ retry scheduling. Sustained contention, database failover, and Redis job loss after dispatch remain unverified.

## Milestone 17 verification

The focused analysis suite passed 29 tests. The full suite passed 96 tests including all 67 previous tests. Prisma schema validation, generation, TypeScript build, offline schema comparison and Compose configuration validation passed. [Processing contracts and limitations](ARCHITECTURE.md#on-demand-evidence-analysis) describe the input windows, thresholds, budgets and evidence references.

The [integrated fixtures](../apps/incident-ingestion/test/evidenceAnalysis.test.js) report compact UTF-8 JSON bytes. Snapshot includes the selected incident. Result and AI context are separate columns. These are synthetic examples, not estimates of PostgreSQL storage.

| Fixture | Snapshot | Full result | AI context |
| --- | ---: | ---: | ---: |
| Four metric samples, two error logs and one failed span | 2,420 | 8,777 | 5,106 |
| 2,500 distinct error entries including multibyte text, default settings | 1,815,654 | 122,288 | 24,214 |
| 100 latency series, finding count raised to 80, default byte limit | 27,357 | 147,478 | 24,356 |

Run from the repository root with Node 24+ in a fresh PowerShell session. These local placeholders are for automated checks only.

```powershell
docker compose config --quiet
Push-Location apps/incident-ingestion
$env:DATABASE_URL = 'postgresql://placeholder:placeholder@127.0.0.1:5432/placeholder'
$env:DIRECT_URL = $env:DATABASE_URL
$env:REDIS_URL = 'redis://127.0.0.1:6379'
npx --no-install prisma validate
npm run prisma:build
node --test --test-isolation=none test/*Analysis.test.js
npm test
# Trim generator whitespace in the regenerated client before checking the diff.
Get-ChildItem src/generated/prisma -Recurse -Filter *.ts | ForEach-Object {
  $body = [IO.File]::ReadAllText($_.FullName)
  $clean = $body -replace '[ \t]+(?=\r?\n|$)', ''
  if ($body -cne $clean) { [IO.File]::WriteAllText($_.FullName, $clean, [Text.UTF8Encoding]::new($false)) }
}
Pop-Location
git diff --check
```

### Live analysis and remaining checks

Processor 1.1.0 was run twice on the same authorized development collection. The stored context grew from 8,105 to 19,024 bytes with 11 descriptive metric series, 13 findings, 20 direct matches and 6 heuristic associations. All 88 references resolved, coverage was unchanged and the repeat returned the same analysis ID. The original snapshot and processor 1.0.0 analysis retained their hashes. No schema changes were needed.

The 5xx mean increase was about 0.0046 errors/s against a 0.1 threshold. Traffic started at zero and percentages and quantiles lacked valid baselines. All 40 unidentified spans had null normalized operations. Their original names cannot be recovered from this snapshot.

Use a migrated disposable PostgreSQL target for the remaining checks of concurrent insert contention, foreign key enforcement and simultaneous source retry. Verify the target before writes.

After confirming that both connection variables point to the migrated disposable database in a separate session, run from the repository root. Supply the ID of an existing synthetic collection.

```powershell
Push-Location apps/incident-ingestion
$collectionId = [guid]::Parse((Read-Host 'Disposable collection UUID')).ToString()
npm run analyze -- $collectionId
npm run analyze -- $collectionId
1..4 | ForEach-Object -Parallel { node src/analysis/command.js $using:collectionId } -ThrottleLimit 4
@'
SELECT "processorVersion", "inputHash", count(*) AS copies,
       bool_and("aiContext"->>'inputHash' = "inputHash") AS same_revision
FROM "IncidentEvidenceAnalysis"
WHERE "collectionId" = :'collection'::uuid
GROUP BY "processorVersion", "inputHash";
'@ | psql "$env:DIRECT_URL" -v ON_ERROR_STOP=1 -v "collection=$collectionId"
Pop-Location
```

The parallel step uses PowerShell 7. Expect one ID for identical inputs, one copy per key and matching revision hashes. On a fresh partial collection, repeat while a source retry commits, then rerun after completion. Check that every stored hash matches a whole before or after snapshot and the old analysis is unchanged. Verify preserved evidence hashes, resolve cited records against their matching revisions and compare compact context bytes with the configured limit. Keep raw evidence out of console output.

## Open issues

- **Webhook delivery and setup.** The checked-in Alertmanager receiver has no webhook target. Compose requires an app-local simulator `.env`, and the simulator has no tracked example. The root example is empty. A tracked setup path and a local firing-to-resolved smoke test are pending.
- **Exposure.** The webhook accepts requests without application-level authentication and Compose publishes the ingestion and observability ports. The development topology also supplies fallback Grafana admin credentials, disables Loki authentication, and grants Alloy Docker socket access. Deployment isolation, authentication, and the treatment of original `AlertEvent` payloads need review before use with sensitive data.
- **Incident identity and reruns.** A group key reuses its incident across firings and retains its one-time collection marker. Duplicate webhook entries append duplicate events. The schema supports later collection IDs, but no production trigger creates a rerun or collects on resolution. Acknowledgement and closure remain enum values without API workflows.
- **Dispatch recovery and retention.** Outbox polling has no terminal failure state or per-record retry schedule. Compose specifies no dedicated Redis volume. If Redis loses accepted jobs after Outbox rows are marked `DISPATCHED`, there is no reconciliation path. Retained jobs and database evidence have no application cleanup policy. Live Outbox dispatch concurrency and recovery after Redis job loss remain pending.
- **Evidence timing.** The reservation fixes the cutoff at first capture for active incidents. Telemetry that arrives late can be absent from a source already recorded as successful or empty, and a duplicate delivery skips those sources. The Jaeger UI endpoint is validated against the pinned image and should be rechecked on upgrade.
- **Shared worker lifecycle.** The dispatcher poll adds an abort listener per wait and leaves it registered when the timer finishes normally. The worker calls `prisma.$disconnect()` on shutdown while the API also explicitly ends the shared `pg` pool through `disconnectDatabase()`.

- **Generated client churn.** `npm test` regenerates tracked Prisma client files. Prisma 7.10.1 adds trailing whitespace. The Milestone 17 client was regenerated and trailing whitespace was trimmed before the final diff check.

<a id="next-milestone-loki-and-jaeger"></a>

## Milestone 16 manual acceptance

Run the configuration and readiness checks from the repository root with the local Docker stack running.

```powershell
docker compose config --quiet
docker compose ps
docker compose exec -T alertmanager amtool check-config /etc/alertmanager/alertmanager.yml
docker compose exec -T loki /usr/bin/loki -config.file=/etc/loki/local-config.yaml -verify-config
docker inspect --format '{{.Config.Image}}' jaeger-container
docker compose logs --tail 20 incident-context-worker
```

On the isolated local simulator, generate one error request. Check for Loki streams and Jaeger traces without printing evidence payloads.

```powershell
$windowStart = [DateTimeOffset]::UtcNow.AddMinutes(-1)
$requestId = [guid]::NewGuid().ToString("N")
curl.exe -sS -o NUL -w '%{http_code}' -H "X-Request-Id: $requestId" http://localhost:5001/api/payments/test-error
Start-Sleep -Seconds 20
$windowEnd = [DateTimeOffset]::UtcNow
$lokiStart = $windowStart.ToUnixTimeMilliseconds() * 1000000
$lokiEnd = $windowEnd.ToUnixTimeMilliseconds() * 1000000
$selector = [uri]::EscapeDataString('{service="payment-service"}')
$lokiResult = Invoke-RestMethod "http://localhost:3100/loki/api/v1/query_range?query=$selector&start=$lokiStart&end=$lokiEnd&direction=backward&limit=10"
@($lokiResult.data.result).Count
$jaegerStart = $windowStart.ToUnixTimeMilliseconds() * 1000
$jaegerEnd = $windowEnd.ToUnixTimeMilliseconds() * 1000
$jaegerResult = Invoke-RestMethod "http://localhost:16686/api/traces?service=payment-service&start=$jaegerStart&end=$jaegerEnd&limit=50&raw=true"
@($jaegerResult.data).Count
```

Use the following commands only when the ingestion API and worker point to the same disposable local PostgreSQL database and the worker uses disposable Redis. The checked-in Alertmanager receiver has no webhook target, so this sends a synthetic v4 notification to the local ingestion API twice.

```powershell
$labels = @{ alertname = 'Milestone16Smoke'; service = 'payment-service'; severity = 'warning' }
$fixture = @{
  version = '4'; groupKey = "milestone16-$requestId"; status = 'firing'
  receiver = 'local-smoke'; truncatedAlerts = 0; externalURL = ''
  groupLabels = $labels; commonLabels = $labels; commonAnnotations = @{}
  alerts = @(@{
    status = 'firing'; labels = $labels; annotations = @{}; generatorURL = ''
    fingerprint = $requestId; startsAt = $windowStart.UtcDateTime.ToString('o')
    endsAt = '0001-01-01T00:00:00Z'
  })
}
$body = $fixture | ConvertTo-Json -Depth 6
1..2 | ForEach-Object {
  Invoke-RestMethod -Method Post -Uri 'http://localhost:3002/api/v1/alerts/webhook' -ContentType 'application/json' -Body $body
}
Start-Sleep -Seconds 10
docker compose logs --tail 30 incident-context-worker
```

With `psql` and `DIRECT_URL` pointing to that disposable database, verify one collection for the smoke group and compare source statuses, evidence counts, and window agreement.

```powershell
@'
SELECT c."collectionId", c."windowStart", c."windowEnd", c.status,
       c."metricsStatus", c."logsStatus", c."tracesStatus",
       jsonb_array_length(c."metricsData"->'queries') AS metrics_queries,
       jsonb_array_length(c."logsData"->'entries') AS log_entries,
       jsonb_array_length(c."tracesData"->'traces') AS traces,
       c."metricsData"->'window' = c."logsData"->'window'
         AND c."logsData"->'window' = c."tracesData"->'window' AS same_window,
       EXISTS (
         SELECT 1
         FROM jsonb_array_elements(c."logsData"->'entries') log_entry
         JOIN jsonb_array_elements(c."tracesData"->'traces') trace
           ON trace->>'traceId' = log_entry->>'traceId'
         WHERE log_entry->>'requestId' = :'smoke_request'
       ) AS error_log_matches_trace
FROM "IncidentContext" c JOIN "Incident" i ON i.id = c."incidentId"
WHERE i."groupKey" = :'smoke_group';
'@ | psql "$env:DIRECT_URL" -v ON_ERROR_STOP=1 -v "smoke_group=milestone16-$requestId" -v "smoke_request=$requestId"
```

Expect one row with `COMPLETE` and matching windows when telemetry is available. The trace and log payloads should share the request ID or trace ID for the simulator error. Use the focused worker suite to reproduce the empty, transient, and permanent failure paths without interrupting local services. [Context collection behavior](ARCHITECTURE.md#context-collection)
