# Architecture

## Services and data flow

| Service | Role |
| --- | --- |
| Payment simulator | Express service on port 5001 with payment and fault controls, health and readiness, Prometheus metrics, structured Docker logs, and OpenTelemetry traces. Request logs carry request IDs and active trace/span IDs. |
| Incident ingestion | Express API on port 3002. Accepts Alertmanager v4 notifications and exposes process liveness at `/health` and database readiness at `/ready`. |
| PostgreSQL | Source of truth for alert history, incident state, Outbox records, and evidence snapshots. The deployment configuration targets external PostgreSQL, with Neon referenced in the database code. |
| Incident context worker | Uses the ingestion image with `npm run worker`. Runs both the PostgreSQL Outbox dispatcher and the BullMQ consumer. |
| Redis | BullMQ transport and job state. Compose starts the worker after Redis passes its health check. |
| Prometheus and Alertmanager | Prometheus scrapes itself and the simulator every 15 seconds. Rules detect sustained 5xx rate, high P95 latency, and scrape failure. Prometheus sends alerts to Alertmanager. The checked-in Alertmanager receiver has no webhook destination. |
| Alloy and Loki | Alloy reads Docker logs, labels them by container and Compose service, excludes itself, and pushes to Loki. Loki uses filesystem-backed storage with seven-day retention. |
| Jaeger and Grafana | Jaeger receives simulator traces over OTLP HTTP and exposes a query UI. Grafana is available for dashboards. The repository has no Grafana datasource or dashboard provisioning. |

```mermaid
flowchart LR
    Pay[Payment simulator] -->|metrics scrape| Prom[Prometheus]
    Prom -->|rule notifications| AM[Alertmanager]
    AM -.->|webhook requires receiver configuration| API[Ingestion API]
    API -->|transaction| PG[(PostgreSQL)]
    PG -->|pending Outbox| Dispatch[Dispatcher]
    Dispatch -->|enqueue| Redis[(Redis / BullMQ)]
    Redis -->|context job| Worker[Context processor]
    Worker -->|metrics| Prom
    Worker -->|logs| Loki
    Worker -->|traces| Jaeger
    Worker -->|incident lookup and snapshot| PG
    Pay -->|Docker logs| Alloy --> Loki
    Pay -->|OTLP traces| Jaeger
```

## Incident ingestion

`POST /api/v1/alerts/webhook` validates the v4 body and alert timestamps. An empty batch is a no-op. A nonempty batch runs in one transaction and returns HTTP 200 after persistence. The service inserts missing alerts, locks fingerprint rows in stable order, and guards latest state using `startsAt` as the lifecycle boundary. `RESOLVED` is terminal within that lifecycle. `endsAt` breaks ties for repeated notifications in the same state. Every accepted alert entry adds an `AlertEvent`, including duplicate and stale deliveries.

The service upserts an incident by Alertmanager `groupKey`, links alerts, and refreshes the current incident and any incidents linked to the same alert IDs. Any current firing alert makes an incident `FIRING`. With no firing alerts, a nontruncated delivery allows `RESOLVED` and sets `resolvedAt` to processing time. The incident start is recalculated from the earliest valid linked alert start. `OPEN` is the creation fallback when state is incomplete. `ACKNOWLEDGED` and `CLOSED` exist in the enum, with no incident management endpoints in the current API. Repeated firings under the same group key reuse the incident row and its initial collection marker.

## Context collection

1. The first observed firing state claims `Incident.initialContextCollectionId` with a conditional update and inserts the Outbox row in the same transaction. Ingestion needs only PostgreSQL. Conflict code `P2034` permits up to three total transaction attempts.
2. The dispatcher polls every two seconds after each batch, claims up to ten eligible `PENDING` rows with `FOR UPDATE SKIP LOCKED`, and gives each claim a token and 30-second lease. It enqueues after commit and only updates a row when its token matches. Enqueue failure releases the claim for a later poll. Expired leases recover claims interrupted by a crash.
3. BullMQ jobs carry `incidentId` and `collectionId` and use `context-<collectionId>` as the job ID. Completed and failed jobs are retained. Thrown processing failures have five total attempts with exponential backoff starting at two seconds. `DISPATCHED` means the queue accepted the job. The snapshot records the collection outcome separately.
4. The processor validates the IDs and loads the incident and linked alert start times. Before sending any backend request, it inserts a reservation in `IncidentContext` with the collection ID, capture time, and window. A concurrent insert uses the winning row's timestamps. Until the first results are persisted, the row has `FAILED` statuses with a retryable `collection_pending` error. The processor reuses the reserved dates across job attempts, including after the incident resolves.
5. Prometheus, Loki, and Jaeger run concurrently with independent deadlines. The processor writes all available outcomes to the existing per-source columns in one transaction, using a PostgreSQL row lock to serialize merges for the same collection. Duplicate work in flight can issue the same queries, but successful evidence survives a failed or empty concurrent attempt. Later attempts skip completed sources and reuse completed Prometheus and Loki query results. Legacy metrics-only snapshots remain readable. A retry that encounters older metrics from a different window can retain the older data as `metricsData.legacyEvidence`.
6. Each collector receives the incident and the reserved `{ start, end }` window as dates. Results have `{ status, data, error }`. Evidence uses an ISO window and a source identifier. `SUCCESS` means usable evidence exists, `EMPTY` means the request succeeded without usable evidence, and `FAILED` means an error left no usable evidence. A failed query alongside usable evidence or a successful empty query may mark the source error `partial`. The snapshot is `COMPLETE` when every source finishes without query errors, `FAILED` when every source fails without partial results, and `PARTIAL` otherwise. Truncation and trace completeness are recorded inside source data.
7. Network failures, timeouts, HTTP 408, 425, 429, and 5xx responses can trigger BullMQ retry after the merged snapshot is persisted. Validation failures, malformed backend data, response or sample budget violations, and other HTTP 4xx responses are recorded as permanent source errors. Invalid job identities, missing incidents, and invalid initial windows fail immediately. Database failures propagate to BullMQ. If all five attempts fail, the retained queue job is failed and the latest persisted evidence remains available. Worker attempt logs contain identifiers, statuses, and the names of sources eligible for retry.

## Prometheus collector

The shared window begins five minutes before the earliest valid incident or linked alert start by default. It ends at capture time for active incidents and at `resolvedAt` for `RESOLVED` or `CLOSED` incidents. The default cap is six hours, applied by moving the start forward. Only `payment-service` is mapped to a Prometheus job. Range query steps are 15 seconds through one hour, 30 seconds through three hours, and 60 seconds above that. Instant queries evaluate at the window end.

Six range queries cover per-route request and 5xx rates, overall 5xx percentage, and per-route P50/P95/P99 latency. Three instant queries cover total request volume by route and status over the window, in-flight requests, and target health. Requests run concurrently with an individual timeout (five seconds by default), a 1,000,000-byte response cap, and a default cap of 10,000 samples per query.

Evidence stores query names, result types, labels, and ISO timestamps with numeric values. Prometheus `NaN` and infinities become `UNDEFINED` samples with null values and reason codes.

## Loki collector

`GET /loki/api/v1/query_range` uses Alloy's `service="payment-service"` label with inclusive start and exclusive end in Unix nanoseconds. The error query selects structured error, fatal, and critical logs or HTTP 5xx entries, up to 200 by default. The recent query defaults to 300 entries. Both request newest-first ordering and have a five-second timeout and a 2,000,000-byte response cap each. Evidence is deduplicated and ordered deterministically, and entries retain query provenance and correlation IDs. The collector retains selected HTTP fields and stream labels, redacts recognized sensitive content in structured messages, and substitutes a placeholder for unstructured text. Results at the entry limit may be truncated. [Loki range API](https://grafana.com/docs/loki/latest/reference/loki-http-api/#query-logs-within-a-range-of-time)

## Jaeger collector

`GET /api/traces` uses the UI API shipped in Compose's Jaeger 2.14.1 image. It searches for spans from `payment-service` in the reserved window using Unix microseconds and `raw=true` to preserve reported span times. Related spans can fall outside the window. Defaults are 50 traces, 100 spans per trace, 2,000 spans across the response, a five-second timeout, and a 2,000,000-byte response cap. Evidence keeps parent references, correlation IDs, duration, error indications, and selected safe attributes. It reports missing parents, invalid records, and results affected by limits. [Jaeger 2.14.1 query parsing](https://github.com/jaegertracing/jaeger/blob/v2.14.1/cmd/jaeger/internal/extension/jaegerquery/internal/query_parser.go), [trace response conversion](https://github.com/jaegertracing/jaeger/blob/v2.14.1/internal/uimodel/converter/v1/json/from_domain.go)

## Data model and migration history

| Model | Identity and relationships |
| --- | --- |
| `Incident` | UUID, nullable unique `groupKey`, severity, lifecycle timestamps, nullable unique initial collection marker |
| `Alert` | UUID and unique fingerprint, latest lifecycle state, labels and annotations in JSONB |
| `IncidentAlert` | Unique incident/alert pair for the many-to-many relationship. Foreign keys cascade link deletion. |
| `AlertEvent` | Many events per alert. Stores received status, timestamp, and the original alert entry in JSONB. |
| `Outbox` | Many runs per incident, each with a unique `collectionId`, dispatch state, and claim/retry metadata |
| `IncidentContext` | Many snapshots per incident, each with a unique `collectionId`, window, aggregate and per-source statuses, and per-source JSONB data/errors |

Events, Outbox rows, and snapshots restrict deletion of their referenced parents. A shared collection UUID correlates an Outbox row and snapshot without a foreign key between them. The migrations create core tables, add group-based ingestion, add the Outbox, backfill the initial marker before allowing multiple Outbox rows per incident, and add context snapshots.

## Runtime configuration

Use `apps/incident-ingestion/.env.example` for variable names and defaults. `DATABASE_URL` is used by the runtime pool. `DIRECT_URL` is required by Prisma CLI configuration, even during client generation. The API and worker prefer IPv4 for the documented Docker/Neon connectivity workaround while retaining the hostname for TLS. Compose expects app-local `.env` files for ingestion/worker and the simulator. The simulator uses `PORT` and optional `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`; its default exporter points to Jaeger on the Compose network.

Compose supplies worker `REDIS_URL`, `PROMETHEUS_URL`, `LOKI_URL`, and `JAEGER_URL`. The `PROMETHEUS_BASELINE_MS` and `PROMETHEUS_MAX_RANGE_MS` names are retained for compatibility and now configure the shared window. Timeout and result limits are listed in the app's environment example. Root `.env` can provide `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` for Compose interpolation. Keep real environment files local. [Environment example](../apps/incident-ingestion/.env.example), [current setup gaps](PROJECT_PROGRESS.md#open-issues)
