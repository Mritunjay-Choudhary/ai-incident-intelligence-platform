# Project progress

## Implemented and verified

| Area | Implemented milestone | Automated coverage |
| --- | --- | --- |
| Simulator and telemetry | Payment faults, health and readiness, request metrics, correlated logs and traces. Compose configures Prometheus, Alertmanager, Alloy, Loki, Jaeger, and Grafana. | Compose configuration validation. No simulator or live telemetry tests in the repository. |
| Incident ingestion | v4 webhook, alert event history, fingerprint lifecycle ordering, incident grouping and resolution, database health checks. | In-memory Prisma tests exercise lifecycle, truncation, shared alerts, repeated deliveries, the initial collection marker, and conflict retries. Database tests exercise pool settings and shutdown. The HTTP route has no direct automated test. |
| Context dispatch | Transactional Outbox, token-based leasing, Redis enqueue, deterministic BullMQ jobs and worker startup. | Substitute queue/Prisma tests exercise enqueue outcomes, stable IDs, dispatcher error redaction, and job processing. Real PostgreSQL locks and Redis recovery remain unverified by this suite. |
| Milestone 16 context collection | A durable shared window, concurrent Prometheus, Loki, and Jaeger queries, evidence-preserving merges, and bounded BullMQ retries. | Collector and worker tests exercise successful, empty, and malformed results, correlation IDs, caps, timeout, partial and total failures, retry, duplicate jobs, legacy snapshots, and overlapping worker attempts. |

Milestone 16 verification ran the focused collector and worker tests, the full `npm test` suite, Prisma schema validation and client build, and `docker compose config --quiet`. Loki compatibility was checked against the range API documentation and Alloy labels. Jaeger compatibility was checked against the pinned 2.14.1 query parser, response converter, and in-memory storage implementation. Milestone 16 uses the existing `IncidentContext` migration.

### Milestone 16 live verification

Live checks used the local Docker Compose stack and the authorized Neon development database with synthetic records.

- **Phase 1 — baseline collection passed.** Prometheus, Loki, and Jaeger responded, and all three collectors returned `SUCCESS` for the test window. Loki returned 20 entries matching the synthetic request IDs during retry preflight.
- **Phase 2 — automatic recovery passed on repeat.** With Loki stopped, the worker persisted a `PARTIAL` snapshot with metrics and traces `SUCCESS` and logs `FAILED`. Loki was restarted after the partial snapshot was captured and took about 16 seconds to report ready. BullMQ retried only logs, with 2-second and 4-second delays, and completed on attempt 3 of 5. The final snapshot was `COMPLETE` with all sources `SUCCESS`, one row for the collection ID, the same window, and unchanged metrics and traces SHA-256 hashes. The harness deadline elapsed while attempt 3 was active, and the database observer subsequently captured completion. The first outage run also recovered, with both Loki and Jaeger failing on its first attempt. A separate preflight encountered a transient Neon connection failure.
- **Phase 3 — concurrent persistence passed all 15 checks across three rounds.** Concurrent reservations retained the winning window. Complementary writes merged without lost updates, and incoming `FAILED` or `EMPTY` results preserved successful evidence, hashes, and error metadata. PostgreSQL reported distinct `READ COMMITTED` transactions and confirmed nine blocking relationships through `pg_blocking_pids()` and `pg_locks`, at the competing `INSERT` and `SELECT … FOR NO KEY UPDATE` statements. Rollback released the lock, discarded the uncommitted evidence, and allowed the waiting write to commit. A final read-only audit found six synthetic collections with one `IncidentContext` row each, all `COMPLETE` with three `SUCCESS` sources, null source errors, and evidence windows matching the reserved windows.

Live coverage included bounded two-writer contention and BullMQ retry scheduling. Sustained contention, database failover, and Redis job loss after dispatch remain unverified.

## Open issues

- **Webhook delivery and setup.** The checked-in Alertmanager receiver has no webhook target. Compose requires an app-local simulator `.env`, and the simulator has no tracked example. The root example is empty. A tracked setup path and a local firing-to-resolved smoke test are pending.
- **Exposure.** The webhook accepts requests without application-level authentication and Compose publishes the ingestion and observability ports. The development topology also supplies fallback Grafana admin credentials, disables Loki authentication, and grants Alloy Docker socket access. Deployment isolation, authentication, and the treatment of original `AlertEvent` payloads need review before use with sensitive data.
- **Incident identity and reruns.** A group key reuses its incident across firings and retains its one-time collection marker. Duplicate webhook entries append duplicate events. The schema supports later collection IDs, but no production trigger creates a rerun or collects on resolution. Acknowledgement and closure remain enum values without API workflows.
- **Dispatch recovery and retention.** Outbox polling has no terminal failure state or per-record retry schedule. Compose specifies no dedicated Redis volume. If Redis loses accepted jobs after Outbox rows are marked `DISPATCHED`, there is no reconciliation path. Retained jobs and database evidence have no application cleanup policy. Live Outbox dispatch concurrency and recovery after Redis job loss remain pending.
- **Evidence timing.** The reservation fixes the cutoff at first capture for active incidents. Telemetry that arrives late can be absent from a source already recorded as successful or empty, and a duplicate delivery skips those sources. The Jaeger UI endpoint is validated against the pinned image and should be rechecked on upgrade.
- **Shared worker lifecycle.** The dispatcher poll adds an abort listener per wait and leaves it registered when the timer finishes normally. The worker calls `prisma.$disconnect()` on shutdown while the API also explicitly ends the shared `pg` pool through `disconnectDatabase()`.

- **Generated client churn.** `npm test` regenerates tracked Prisma client files. Prisma 7.10.1 produced whitespace-only differences during this audit. The documentation change excludes that generated diff.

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
