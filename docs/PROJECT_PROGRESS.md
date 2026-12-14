# Project progress

## Implemented and verified

| Area | Implemented milestone | Automated coverage |
| --- | --- | --- |
| Simulator and telemetry | Payment faults, health and readiness, request metrics, correlated logs and traces. Compose configures Prometheus, Alertmanager, Alloy, Loki, Jaeger, and Grafana. | Compose configuration validation. No simulator or live telemetry tests in the repository. |
| Incident ingestion | v4 webhook, alert event history, fingerprint lifecycle ordering, incident grouping and resolution, database health checks. | In-memory Prisma tests exercise lifecycle, truncation, shared alerts, repeated deliveries, the initial collection marker, and conflict retries. Database tests exercise pool settings and shutdown. The HTTP route has no direct automated test. |
| Context dispatch | Transactional Outbox, token-based leasing, Redis enqueue, deterministic BullMQ jobs and worker startup. | Substitute queue/Prisma tests exercise enqueue outcomes, stable IDs, dispatcher error redaction, and job processing. Real PostgreSQL locks and Redis recovery remain unverified by this suite. |
| Metrics context | Prometheus query windows and adaptive steps, bounded and normalized results, per-query failure reporting, persisted context snapshots. | Injected fetch and Prisma tests exercise query shapes, bounds, no data, malformed responses, timeouts, partial results, retry merging, and processor persistence. |

The documentation audit ran `npm test` from `apps/incident-ingestion/` with Node 24 and local placeholder database URLs. All 40 tests passed. `docker compose config --quiet` also passed in the local checkout. Manual verification consisted of inspecting source, migration SQL, configuration, and test fixtures. Runtime verification against a live PostgreSQL/Redis/observability stack and the migration state of any deployed database remain unverified. No recorded manual end-to-end results were found in the repository.

## Open issues

- **Webhook delivery and setup.** The checked-in Alertmanager receiver has no webhook target. Compose requires an app-local simulator `.env`, and the simulator has no tracked example. The root example is empty. A tracked setup path and a local firing-to-resolved smoke test are pending.
- **Exposure.** The webhook accepts requests without application-level authentication and Compose publishes the ingestion and observability ports. The development topology also supplies fallback Grafana admin credentials, disables Loki authentication, and grants Alloy Docker socket access. Deployment isolation, authentication, and the treatment of original `AlertEvent` payloads need review before use with sensitive data.
- **Incident identity and reruns.** A group key reuses its incident across firings and retains its one-time collection marker. Duplicate webhook entries append duplicate events. The schema supports later collection IDs, but no production trigger creates a rerun or collects on resolution. Acknowledgement and closure remain enum values without API workflows.
- **Dispatch recovery and retention.** Outbox polling has no terminal failure state or per-record retry schedule. Compose specifies no dedicated Redis volume. If Redis loses accepted jobs after Outbox rows are marked `DISPATCHED`, there is no reconciliation path. Retained jobs and database evidence have no application cleanup policy. A real PostgreSQL/Redis concurrency and recovery test is pending.
- **Snapshot retry semantics.** Active-window retries can query a later window while the row keeps its original top-level window and `capturedAt`. An incoming empty successful query can replace older samples while the source remains `SUCCESS`. The read/merge/update path has no explicit row lock or version check for overlapping attempts. Resolve these semantics when integrating multiple sources.
- **Shared worker lifecycle.** The dispatcher poll adds an abort listener per wait and leaves it registered when the timer finishes normally. The worker calls `prisma.$disconnect()` on shutdown while the API also explicitly ends the shared `pg` pool through `disconnectDatabase()`.

- **Generated client churn.** `npm test` regenerates tracked Prisma client files. Prisma 7.10.1 produced whitespace-only differences during this audit. The documentation change excludes that generated diff.

## Next milestone: Loki and Jaeger

1. Agree on one incident-scoped window per collection attempt, source result shapes, and bounded timeout, response, and evidence budgets. Define safe service filters and preserve trace/request correlation fields where available.
2. Implement and test Loki log retrieval and Jaeger trace retrieval in their own collectors. Cover successful normalization, empty results, malformed responses, timeout, limits, and safe errors using injected clients or fetch.
3. Integrate both into the context processor and snapshot merge. Verify full success, one source failing while others persist, retries preserving evidence, and repeated or concurrent jobs for one collection ID. Verify existing metrics-only snapshots remain readable.
4. Verify an isolated local pipeline from a simulator fault to a persisted snapshot with metrics, logs, and traces. Record actual live checks here when performed. [File ownership and integration rules](../AGENTS.md#parallel-execution)
