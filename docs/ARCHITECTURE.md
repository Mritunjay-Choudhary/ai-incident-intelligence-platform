# Architecture

## Dashboard modes

The portfolio build serves a public showcase at `/` and the dashboard at `/dashboard`. Vercel serves static assets and a fixed set of dashboard route rewrites. The demo reads a bundled, sanitized fixture through the same read contract as the connected dashboard. Approval, execution and recovery replay use temporary browser state. The connected transport and mutation controls are excluded from the static build. The public HTML and Vercel response policies block browser connections. [Public deployment configuration](DEPLOYMENT.md#public-demonstration)

### Connected dashboard

The React and TypeScript client in [apps/dashboard](../apps/dashboard) uses React Router for deep links, Tailwind and shadcn/ui with Radix for controls, Lucide icons, Recharts and TanStack Query. The local Vite dev and preview servers expose a same-origin proxy on `127.0.0.1:5173`. The optional Compose profile runs the built client through Vite preview as an unprivileged user. [Setup and checks](LOCAL_OPERATIONS.md#read-only-incident-dashboard)

Only the server processes receive `DASHBOARD_TOKEN` (32–128 base64url characters). The proxy validates the loopback host and port, origin, fetch site, method and path. It rebuilds requests to loopback (default port 3002) or the fixed ingestion service in Compose. Express checks the bearer with a constant-time comparison and disables HTTP caching before any dashboard body parsing. A missing or invalid token denies access. Production requires valid single-workspace accounts unless the trusted loopback deployment explicitly enables anonymous reads. The private proxy bounds upstream responses and relays only scoped session cookies. Dashboard endpoints access stored records and policy-controlled simulator management.

Compose interpolates the shared credential from the invoking shell or the repository-root `.env`. The [setup command](../scripts/configure-dashboard.mjs) can import the single token from an existing dashboard app file, without forwarding other environment values. The dashboard image excludes environment files. Run Compose `up` for both services after changes so the proxy and API receive the same value. The proxy returns the stable code `DASHBOARD_NOT_CONFIGURED` with HTTP 503 when its own configuration is absent or invalid. The client recognizes that code and HTTP statuses without showing upstream error bodies.

### Dashboard sessions and management

[Account setup](LOCAL_OPERATIONS.md#authenticated-dashboard-management) uses a local file outside the image build contexts. Only ingestion receives `DASHBOARD_USERS`, a JSON list of up to 32 unique lowercase usernames, one role per account, 16-byte salts and 64-byte scrypt hashes (hex, N=32768, r=8, p=3). Configured accounts require login for every data route. Invalid account data or enabling mutations without accounts fails closed. Use a trusted single ingestion process on an isolated development network. The servers communicate over HTTP and cookies on a host are shared across ports. Do not run untrusted services on that host.

The [session middleware](../apps/incident-ingestion/src/dashboard/session.js) bounds password verification to two concurrent checks, five attempts per username and 20 total per rolling minute per process. Successful sign-in rotates the 256-bit random session ID. A host-only `Secure`, `HttpOnly`, `SameSite=Strict` cookie scopes it to `/api/v1/dashboard`. Use a browser supporting secure cookies on loopback. The server keeps at most 128 sessions, expires them after 30 minutes without extension and revokes them on logout or restart. The browser keeps the CSRF token in memory and clears its query cache on account changes. Cross-tab notifications carry only a timestamp.

The [proxy](../apps/dashboard/server/proxy.ts) requires same-origin POSTs, a custom header and JSON, forwards only its own bearer, the scoped cookie and necessary request headers, and rejects redirects. The backend rejects direct browser origins and requires the bearer even for login. Login uses `X-Dashboard-CSRF: login` with the mandatory origin check at the proxy. Other POSTs require the unpredictable session-bound value from `/session` or `/login`. Both layers limit request bodies to 2 KiB. POST query parameters and unexpected body fields are invalid. Responses exclude credentials, raw controller results and free-form error messages.

| Route under `/api/v1/dashboard` | Access and payload |
| --- | --- |
| GET `/session` | Sign-in requirement, current user and role, expiry, CSRF value and server switches. |
| POST `/login`, POST `/logout` | Login takes `{username,password}`. Logout takes `{}` and clears the cookie and server session. |
| GET `/executions/:id` | Any signed-in user. Validated binding and policy, actor display fields, risk, report-scoped evidence references, limitations, observations and latest 50 projected events. Use `/audit?executionId=…` for paginated history. |
| POST `/executions` | Operator sends `{planId,action}`. The existing service returns the deterministic request for repeat submissions. |
| POST `/executions/:id/approve` or `/reject` | Approver sends `{approvalDigest,version}`. An approver cannot approve their own request. Rejection can revoke an approval before reservation. |
| POST `/executions/:id/execute` | Operator sends `{approvalDigest,version,confirm:true}`. Requires the independent dispatch switch and a current approval. |
| POST `/executions/:id/reconcile` | Operator sends `{approvalDigest,version}`. Observes uncertain, applied or abandoned executing records without issuing a simulator write. |

All five management operations require `DASHBOARD_MUTATIONS_ENABLED=true` and return `{id,state}` on success. A viewer cannot mutate. The [management router](../apps/incident-ingestion/src/dashboard/management.js) derives actors from sessions and delegates to the [same execution service](#human-approved-simulator-remediation) as the CLI. The service checks the reviewed row version and approval digest against persisted data. The UI reloads authoritative state after each attempt, including ambiguous failures. It never queues or retries a mutation. A missing session returns 401, denied role or CSRF 403, a stale review or failed precondition 409, and login throttling 429.

### Dashboard API

All paths below are relative to `/api/v1/dashboard`. Lists return `{items, page, limit, total}` with page 1–10,000 and limit 1–50 (defaults 1 and 20). Unrecognized and repeated parameters are invalid. Database lists use a stable ID tie-breaker and consistent row/count reads within a request. Offset pages can shift when records arrive between requests. Resource IDs are UUIDs except execution IDs (64 lowercase hexadecimal characters), audit event IDs (decimal strings) and report-local evidence IDs. Invalid requests return 400, access failures 403, missing individual resources 404 and disallowed methods 405. Internal failures have generic messages. The proxy can return 503 for missing configuration or 502 for an unavailable upstream.

| GET path | Result and filters |
| --- | --- |
| `/overview` | Total, active (OPEN, FIRING, ACKNOWLEDGED), critical active and RESOLVED counts, six most recently updated incidents and 14 UTC days including today. Activity counts current incident start and resolution timestamps, so it cannot reconstruct earlier reopen cycles. |
| `/incidents` | Search `q` by literal case-insensitive title or service substring or exact UUID. Optional exact `service`, `status`, `severity`. Sort by `startedAt` (default), `updatedAt` or `severity`, with `order=asc` or `desc` (default, critical first for severity). |
| `/incidents/:incidentId` | Display fields, lifecycle timestamps and linked alert count. |
| `/incidents/:incidentId/alerts` | Current state and times of linked alerts. |
| `/memory` | Search up to 100 characters of literal case-insensitive text across identifiers, action, metric, route, service and evidence sources. Returns paginated recovery records plus global counts independent of the filter. |
| `/incidents/:incidentId/memory` | Latest ten retrieval decisions and up to 64 audited candidates per decision. Includes fingerprint agreement, lexical rank, optional cosine, hybrid score, exclusions, reuse restrictions and completed RCA provenance. |
| `/incidents/:incidentId/timeline` | Incident boundaries, linked alert events, snapshots, analyses, searches, RCA modes, plans, execution audit, memory capture and invalidation, merged in PostgreSQL before pagination. |
| `/incidents/:incidentId/contexts` | Capture and window timestamps, collection IDs, snapshot and source statuses. |
| `/incidents/:incidentId/contexts/:collectionId/metrics` | Known series with units, route or HTTP status where available and 256-sample segments. Undefined samples remain timestamped gaps. Up to 32 queries and 2,000 segments. |
| `/incidents/:incidentId/contexts/:collectionId/logs` | Structured entries, up to 4,000 scanned. Optional severity `level` and `q` (up to 80 characters) filter projected fields. Only known simulator event messages are displayed. |
| `/incidents/:incidentId/contexts/:collectionId/traces` | Up to 400 traces and 100 spans per trace, parent links, microsecond timing, safe operations and completeness. |
| `/incidents/:incidentId/analyses`, `/incidents/:incidentId/analyses/:analysisId` | Processor versions, then selected findings and limitations. |
| `/incidents/:incidentId/pipeline` | Persisted context and stage status for the same incident and collection, authorized through the existing dashboard router. |
| `/incidents/:incidentId/reports`, `/incidents/:incidentId/reports/:reportId` | Historical RCA states, versions, assessment modes and memory IDs, then the selected assessment, claims, hypotheses, evidence IDs, gaps and investigation suggestions. |
| `/incidents/:incidentId/reports/:reportId/citations/:evidenceId` | Validated pointers and summaries of original observations or a stale/missing result. |
| `/plans`, `/executions`, `/audit` | Historical recommendations with RCA mode and optional memory link, recorded execution states and append-only events. Optional `incidentId` on each, plus `executionId` on audit. Application and observed symptom recovery are separate. |

The [memory dashboard](../apps/dashboard/src/Memory.tsx) uses the same query cache and read adapter as incidents. The [connected projection](../apps/incident-ingestion/src/dashboard/memory.js) runs behind dashboard authentication and sessions. It returns numeric observations, source categories, catalog-matched validation steps and safe identifiers. Raw telemetry, embeddings, credentials, prompts and approval bindings stay outside the projection. Search reads stored decisions and performs no inference. There are no memory writes through the dashboard.

Active means no invalidation has been recorded. Eligibility still depends on the current evidence and policy. Search totals include abstentions and distinguish exact from similar candidates. LLM calls avoided counts distinct searches linked to completed, zero-attempt reused assessments. This counts bypass decisions, without extrapolating retries, costs or time saved. The incident view joins the completed successor stage to its search, so a fresh fallback remains distinguishable even when an exact candidate was originally selected.

The [offline reader](../apps/dashboard/src/demo/reader.ts) implements the same paths from simulated data. The landing replay is a separate four-case illustration. Neither browser interactions nor filters alter the fixture's totals. The local [24.4 measurements](acceptance/milestone-24-4.md) appear separately from simulated dashboard statistics.

Source views read one stored source, flag truncation and distinguish pending/missing, failed, empty, partial and successful collection. Timestamps describe captured evidence. Analysis and report detail check stored source hashes against the current collection. A revision mismatch is stale, and unverifiable history is labeled separately. On expansion, a citation checks the stored mapping against the original analysis context and resolves each pointer through [createEvidenceResolver](../apps/incident-ingestion/src/analysis/identity.js). A change to an unrelated source need not invalidate that citation. A replaced observation cannot be reconstructed from a new value at the same index.

The browser caches by request path in memory. Queries stay fresh for 20 seconds and expire after three inactive minutes. Mounted incident, overview and history queries poll every minute in the foreground. Evidence is fetched on selection and citations on expansion. Manual refresh refetches active queries. Requests use abort signals, no automatic retries and no focus refetch. A failed refresh preserves prior data with a warning. The last-update indicator reflects the oldest successful load among visible queries.

## Services and data flow

| Service | Role |
| --- | --- |
| Dashboard (optional) | Local workspace on port 5173 with read-only defaults and opt-in authenticated remediation. |
| Payment simulator | Express service on port 5001 with payment and fault controls, health and readiness, Prometheus metrics, structured Docker logs, and OpenTelemetry traces. Request logs carry request IDs and active trace/span IDs. |
| Incident ingestion | Express API on port 3002. Accepts Alertmanager v4 notifications and exposes process liveness at `/health` and database readiness at `/ready`. |
| PostgreSQL | Source of truth for alert history, incident state, Outbox records, evidence snapshots, downstream stages and RCA request budgets. The deployment configuration supports Neon. |
| Incident context worker | Runs the PostgreSQL Outbox dispatcher, BullMQ consumer and PostgreSQL pipeline processor. The image compiles Prisma at build time and runs Node directly so it receives container signals. |
| Redis | BullMQ transport and job state for context collection. Compose uses an append-only log on a named volume and a 128 MB `noeviction` limit. PostgreSQL retains the recovery state if queue data is lost. |
| Prometheus and Alertmanager | Prometheus scrapes itself and the simulator every 15 seconds. Alertmanager forwards firing and resolved notifications for sustained 5xx rate, high P95 latency, and scrape failure to ingestion. |
| Alloy and Loki | Alloy receives Docker syslog, labels it by container and Compose service, and pushes it to Loki. Loki uses filesystem-backed storage with seven-day retention. |
| Jaeger and Grafana | Jaeger receives simulator traces over OTLP HTTP and exposes a query UI. Grafana is available for dashboards. The repository has no Grafana datasource or dashboard provisioning. |

```mermaid
flowchart LR
    Pay[Payment simulator] -->|metrics scrape| Prom[Prometheus]
    Prom -->|rule notifications| AM[Alertmanager]
    AM -->|firing and resolved webhook| API[Ingestion API]
    API -->|transaction| PG[(PostgreSQL)]
    PG -->|pending Outbox| Dispatch[Dispatcher]
    Dispatch -->|enqueue| Redis[(Redis / BullMQ)]
    Redis -->|context job| Worker[Context processor]
    Worker -->|metrics| Prom
    Worker -->|logs| Loki
    Worker -->|traces| Jaeger
    Worker -->|incident lookup and snapshot| PG
    PG -->|claim due stage| Pipeline[Pipeline processor]
    Pipeline -->|result and next stage| PG
    Pay -->|Docker logs| Alloy --> Loki
    Pay -->|OTLP traces| Jaeger
```

## Incident ingestion

`POST /api/v1/alerts/webhook` verifies the sender before reading the bounded v4 JSON body. The sender's bearer is mandatory in production. The route accepts 25 alerts and 100 KiB per notification and limits concurrent persistence and request rate. An empty batch is a no-op. A nonempty batch runs in one transaction and returns HTTP 200 after persistence. The service inserts missing alerts, locks fingerprint rows in stable order, and guards latest state using `startsAt` as the lifecycle boundary. `RESOLVED` is terminal within that lifecycle. `endsAt` breaks ties for repeated notifications in the same state. Every accepted alert entry adds an `AlertEvent`, including duplicate and stale deliveries.

The service upserts an incident by Alertmanager `groupKey`, links alerts, and refreshes the current incident and any incidents linked to the same alert IDs. Any current firing alert makes an incident `FIRING`. With no firing alerts, a nontruncated delivery allows `RESOLVED` and sets `resolvedAt` to processing time. The incident start is recalculated from the earliest valid linked alert start. `OPEN` is the creation fallback when state is incomplete. `ACKNOWLEDGED` and `CLOSED` exist in the enum, with no incident management endpoints in the current API. Repeated firings under the same group key reuse the incident row and its initial collection marker.

On the Compose network, Alertmanager posts to `http://incident-ingestion:3002/api/v1/alerts/webhook` with the bearer from its mounted secret. It groups by service and alert name, waits 10 seconds to send the initial group and permits group updates every 30 seconds. Persistent firing groups repeat every four hours. Each payload carries at most 25 alerts and marks truncation, which prevents the ingestion transaction from resolving the incident on incomplete input. [Receiver configuration](../monitoring/alertmanager/alertmanager.yml)

## Context collection

1. The first observed firing state claims `Incident.initialContextCollectionId` with a conditional update and inserts the Outbox row in the same transaction. Ingestion needs only PostgreSQL. Conflict code `P2034` permits up to three total transaction attempts.
2. The dispatcher claims up to ten due `PENDING` rows by default with `FOR UPDATE SKIP LOCKED` and assigns each a 60-second lease. It records each publication attempt before calling Redis, acknowledges with the claim token, and backs off with jitter from two seconds up to five minutes after an unconfirmed publish. After 12 publication attempts it only probes for the job. A confirmed missing job ends dispatch with `context_dispatch_exhausted`. A failed probe leaves the row eligible for another probe when Redis returns.
3. BullMQ jobs carry `incidentId` and `collectionId` and use `context-<collectionId>` as the job ID. `DISPATCHED` records queue acceptance or observation by the consumer. BullMQ backs off from two seconds with jitter. PostgreSQL independently limits collection to five claimed attempts across jobs and Redis restarts. Successful jobs have a one-day or 1,000-job retention bound. Failed jobs have a three-day or 2,000-job bound. BullMQ applies age-based removal when later jobs finish.
4. The processor validates the IDs and loads the incident and linked alert start times. Before sending any backend request, it inserts a reservation in `IncidentContext` with the collection ID, capture time, and window. A concurrent insert uses the winning row's timestamps. Until the first results are persisted, the row has `FAILED` statuses with a retryable `collection_pending` error. The processor reuses the reserved dates across job attempts, including after the incident resolves.
5. The processor takes a PostgreSQL collection claim with a default 75-second lease before reserving evidence. The owner runs Prometheus, Loki, and Jaeger concurrently with independent deadlines bounded by the lease. A replacement waits out a live lease, and the original token must still own the row when it starts persistence. Later attempts skip completed sources and reuse completed Prometheus and Loki query results. Legacy metrics-only snapshots remain readable and a retry can retain older data from another window as `metricsData.legacyEvidence`.
6. Each collector receives the incident and the reserved `{ start, end }` window as dates. Results have `{ status, data, error }`. Evidence uses an ISO window and a source identifier. `SUCCESS` means usable evidence exists, `EMPTY` means the request succeeded without usable evidence, and `FAILED` means an error left no usable evidence. A failed query alongside usable evidence or a successful empty query may mark the source error `partial`. The snapshot is `COMPLETE` when every source finishes without query errors, `FAILED` when every source fails without partial results, and `PARTIAL` otherwise. Truncation and trace completeness are recorded inside source data.
7. Network failures, timeouts, HTTP 408, 425, 429, and 5xx responses can trigger BullMQ retry after the merged snapshot commits. Validation failures, malformed backend data, response or sample budget violations, and other HTTP 4xx responses are permanent source errors. Invalid job identities and invalid initial windows fail immediately. A failed or completed BullMQ job is treated as terminal and the reconciler settles the PostgreSQL outcome after the collection lease expires. Existing evidence and its limitations remain available even when BullMQ's retry budget was spent during a database interruption.

The reconciler scans eligible, dispatched, unfinalized rows in bounded pages. It checks Redis before changing delivery. Waiting, delayed, active, and other observed nonterminal jobs stay with BullMQ. A Redis error or inconclusive state defers the decision. A confirmed missing job can be published with the same ID and only the remaining collection-attempt budget. PostgreSQL reserves at most four repair publications under an expiring token. Once a budget is exhausted, reconciliation finalizes the stored snapshot or records a terminal failure if no snapshot exists. Finalized collections are ineligible for repair even after Redis expiry or loss. Historical dispatched rows remain outside automatic repair. A legacy job already present in Redis can finish collection without scheduling analysis.
## Automated incident intelligence

New incident rows created by ingestion carry an eligibility marker. Existing rows use the false default, including incidents redelivered by Alertmanager. The collector records the final outcome and schedules evidence analysis in the same PostgreSQL transaction. Retry exhaustion keeps committed partial evidence and its source limitations.

`IncidentPipelineStage` is the durable downstream queue for analysis, optional retrieval, RCA and recommendation. A stage ID binds its kind, collection, upstream revision, processing versions and configuration. PostgreSQL leases analysis and recommendation for 30 seconds, retrieval for 60 seconds and RCA for 450 seconds. The token and database-clock expiry are checked under a row lock. Expired owned claims and transient failures consume a default budget of five failures with capped jittered retry delays. Permanent failures record a stable code. Result writes and successor creation share the stage transaction and deterministic database identities preserve existing artifacts.

Automatic external RCA requires `AUTO_RCA_ENABLED=true`. Analysis still runs when RCA is disabled and the stage records a skip. When enabled, the scheduled request pins the provider and model settings. Before dispatch, PostgreSQL checks the current stage claim and reserves the configured maximum HTTP attempts in `RcaRequestBudget`. The default limits are one in-flight automatic RCA and 12 attempts reserved per UTC admission day. Retries after midnight stay charged to the admission day. Use the same limits across replicas sharing the database. Capacity and budget deferrals carry a retry time and do not consume the stage failure budget. Terminal provider quota or rate-limit failures have no scheduled retry. An expired in-flight provider lease becomes uncertain. A valid provider reservation may commit its result after the stage owner changes. Only the current stage owner can schedule a successor, and it can publish the stored result without contacting the provider. Once the stage retry budget is spent, automatic provider dispatch is disabled for the claim and two further failed reconciliation passes leave an uncertain stage for inspection. [Provider and execution](#provider-and-execution)

The dashboard reads collection leases, retry and finalization records, and downstream stages from PostgreSQL. It shows pending, queued, processing, retrying, completed, failed, quota-deferred, uncertain and skipped outcomes where applicable, with allowlisted explanations and recorded retry times. A partial collection remains visible. Automatic recommendation requires a validated, persisted RCA. Remediation requests, approvals and dispatch continue through the existing authorized workflow. Reconciliation of uncertain remediation observes the target and preserves the winning audit state if concurrent checks finish or a commit acknowledgement is lost.

### Memory-assisted RCA

```mermaid
flowchart TD
    E["Current evidence analysis"] --> R["Optional hybrid search and durable audit"]
    R -->|eligible exact match| V["Revalidate recovery, policy and current citations"]
    V -->|valid| A["New deterministic assessment"]
    V -->|ineligible| F["Fresh RCA"]
    R -->|similar| H["Bounded historical comparison and current evidence"]
    H --> L["Provider and response validation"]
    R -->|no match or unavailable| F
    F --> L
    A --> P["Deterministic recommendation policy"]
    L --> P
    P -->|eligible proposal| G["New request, independent approval and confirmation"]
    G --> S["Simulator receipt and measured recovery"]
    S -->|verified under traffic| M["Commit memory and pending embedding together"]
    M --> B["Separate leased MiniLM batch"]
    B -->|ready vector| R
```

The diagram shows the enabled private pipeline. Capture can run independently of provider automation. The [release exercise](acceptance/milestone-24-6.md) injected a mock provider and ran the encoder on the host. The standalone dashboard has no access to this pipeline.

The [worker](../apps/incident-ingestion/src/workers/pipelineStages.js) schedules `RETRIEVAL` after analysis only with both `AUTO_RCA_ENABLED=true` and `INCIDENT_MEMORY_ENABLED=true` and a trusted target profile. Existing stages and manual RCA keep their original route. The worker asks [hybrid retrieval](#local-embeddings-and-hybrid-retrieval) for one hit. Local inference runs outside transactions. The search audit, selected hit, completion of the owned stage and creation of the RCA stage commit together. The retrieval result ID points to the search even on abstention. A search error before publication produces an audited `NO_MATCH`. Publication failures use stage recovery, with a final attempt to record abstention after the retry budget. A lost claim cannot publish a partial decision.

The [assessment selector](../apps/incident-ingestion/src/rca/memory.js) checks the recorded first hit against its query, profile, model, embedding, content hash and compatible policy versions. It locks the source memory against concurrent invalidation, verifies the original approved action and traffic-backed recovery and rebuilds current evidence and the AI context from the latest snapshot.

| Search outcome | Assessment |
| --- | --- |
| `EXACT_MATCH` | `REUSED` requires a fresh firing incident, complete coverage without truncation, the same fingerprint, a current threshold breach and an independent same-route log or trace within 30 seconds. The deterministic `reuse-1.0.0` assessment describes the corroborated symptom and leaves causality unconfirmed. Both citations resolve to direct findings in the new evidence map. Validation, insertion and scheduling recommendation share the RCA claim transaction. No provider or quota reservation is involved. |
| `SIMILAR_MATCH` | `ASSISTED` uses `rag-1.0.0` with one untrusted historical comparison. Only a closed metric label, before and after values, traffic count and fixed recovery and causality labels enter the prompt. History has no evidence IDs. Instructions and data count against the same input budget. The worker drops history if it would displace a current observation. |
| `NO_MATCH`, failed retrieval or lost eligibility before admission | `FRESH` preserves the standard provider request, prompt, validation and identity. With automatic RCA disabled the worker skips dispatch. |

The [migration](../apps/incident-ingestion/prisma/migrations/20261228200000_pipeline_memory_rca/migration.sql) defaults older assessments to `FRESH`. Assisted and reused requests bind the search, memory ID and content hash separately from the evidence map. A composite foreign key points to the selected hit. The worker rechecks assisted eligibility during quota admission. For a provider call following retrieval, it pins the request hash on the stage in the same transaction as the attempt reservation. Replacement owners reconcile only that request, including ambiguous outcomes, even if the memory is revoked or the feature disabled in the meantime.

Every completed assessment passes through deterministic recommendation. Plan identity includes memory provenance when present. Recommendation, request, approval, preflight and dispatch validation reject revoked or incompatible sources. Execution also requires the same target profile. No historical approval, fault revision, execution identity or permission transfers. Every correction still requires fresh live checks, a separate human approver and explicit dispatch.

### Worker operation and recovery

Outbox dispatch and context reconciliation run one awaited loop each. Pipeline loops use token-fenced exclusive claims, with one loop by default. Idle ceilings default to eight seconds for dispatch, 20 seconds for collection reconciliation, and ten seconds for stage scheduling. Dispatcher and reconciliation batches default to ten and 25 records. The existing Outbox state/lease and unfinalized collection indexes, stage poll index and automatic RCA lease index support the due-work and concurrency predicates. Health sampling shares the worker pool, which Compose limits to six connections by default. Standalone processes use ten by default. [Worker settings](../apps/incident-ingestion/.env.example)

The worker binds a private `/health` and `/metrics` listener. PostgreSQL readiness and durable counts come from one bounded sample every 15 seconds. Prometheus scrapes dependency status, backlog, retries, dispatch and collection failures, Redis repair counts, stage failures and pool usage. Metrics omit raw errors and per-incident labels. Compose publishes no host port for this listener. On SIGTERM or SIGINT the worker stops taking work, releases undispatched Outbox claims it still owns, drains active operations, and closes Redis and the shared database pool. The default 50-second process deadline is shorter than the 65-second Compose grace period. Work cut off by the deadline follows the same durable lease recovery.

Operator recovery uses an exact record ID and observed attempt count. Exhausted initial dispatch can get one extra publication when Redis confirms absence and there is no snapshot, collection claim or prior recovery. An exhausted analysis, retrieval or recommendation can get one new internal retry allowance if it has no result or active claim. The lifetime attempt count and prior evidence stay in PostgreSQL. Finalized collection records, incompatible inputs, ambiguous RCA calls and uncertain remediation effects are ineligible. [Operator commands](../README.md#production-reliability)

## Prometheus collector

The shared window begins five minutes before the earliest valid incident or linked alert start by default. It ends at capture time for active incidents and at `resolvedAt` for `RESOLVED` or `CLOSED` incidents. The default cap is six hours, applied by moving the start forward. Only `payment-service` is mapped to a Prometheus job. Range query steps are 15 seconds through one hour, 30 seconds through three hours, and 60 seconds above that. Instant queries evaluate at the window end.

Six range queries cover per-route request and 5xx rates, overall 5xx percentage, and per-route P50/P95/P99 latency. Three instant queries cover total request volume by route and status over the window, in-flight requests, and target health. Requests run concurrently with an individual timeout (five seconds by default), a 1,000,000-byte response cap, and a default cap of 10,000 samples per query.

Evidence stores query names, result types, labels, and ISO timestamps with numeric values. Prometheus `NaN` and infinities become `UNDEFINED` samples with null values and reason codes.

## Loki collector

`GET /loki/api/v1/query_range` uses Alloy's `service="payment-service"` label with inclusive start and exclusive end in Unix nanoseconds. The error query selects structured error, fatal, and critical logs or HTTP 5xx entries, up to 200 by default. The recent query defaults to 300 entries. Both request newest-first ordering and have a five-second timeout and a 2,000,000-byte response cap each. Evidence is deduplicated and ordered deterministically, and entries retain query provenance and correlation IDs. The collector retains selected HTTP fields and stream labels, redacts recognized sensitive content in structured messages, and substitutes a placeholder for unstructured text. Results at the entry limit may be truncated. [Loki range API](https://grafana.com/docs/loki/latest/reference/loki-http-api/#query-logs-within-a-range-of-time)

## Jaeger collector

`GET /api/traces` uses the UI API shipped in Compose's Jaeger 2.14.1 image. It searches for spans from `payment-service` in the reserved window using Unix microseconds and `raw=true` to preserve reported span times. Related spans can fall outside the window. Defaults are 50 traces, 100 spans per trace, 2,000 spans across the response, a five-second timeout, and a 2,000,000-byte response cap. Evidence keeps parent references, correlation IDs, duration, error indications, and selected safe attributes. It reports missing parents, invalid records, and results affected by limits. [Jaeger 2.14.1 query parsing](https://github.com/jaegertracing/jaeger/blob/v2.14.1/cmd/jaeger/internal/extension/jaegerquery/internal/query_parser.go), [trace response conversion](https://github.com/jaegertracing/jaeger/blob/v2.14.1/internal/uimodel/converter/v1/json/from_domain.go)

## On-demand evidence analysis

`npm run analyze -- <collectionId>` in the ingestion app builds the client, reads one collection and its incident, computes an analysis, stores it and prints identifiers, the input hash and context size. The manual command uses the same processor and persistence contract as the automated stage.

The [processor](../apps/incident-ingestion/src/analysis/process.js) takes an IncidentContext with its incident and optional numeric overrides. [Processing configuration](../apps/incident-ingestion/src/analysis/contracts.js) supplies defaults and validates overrides. Processor `1.1.0` returns a full result and context format `1`. Pure analyzers receive the source status, data, error, incident service, window and onset in epoch milliseconds, and effective configuration. They return summaries, findings, internal observations for joins, limitations and quality counters. No input arrays are sorted or changed in place.

Coverage records the stored status separately from pending, partial, incomplete, excluded and truncated flags, analysis counts and malformed or duplicate records. Counts describe retained observations. Zero processed items from a failed source say nothing about activity. A successful source can have query failures. Empty metrics can still have undefined samples. Failed sources do not supply findings. Conflicting source windows, unsupported services and separate legacy evidence are excluded. A missing source window is flagged and the reserved bounds still apply.

### Normalized inputs and rules

| Source | Stored fields used | Interpretation and default rules |
| --- | --- | --- |
| [Metrics](../apps/incident-ingestion/src/analysis/metrics.js) | `metricsData.queries[]` has name, resultType and either error or `series[].{labels,samples}`. Samples have ISO timestamp and numeric value, or null with `sampleStatus=UNDEFINED`. | Per-series valid count, extrema, peak and latest times, arithmetic sample mean and latest value. Matrix samples in the reserved window split at Incident.startedAt, with onset included in the incident. Require two valid points on each side for changes. Flag mean 5xx rate increases of 0.1 errors/s, overall 5xx increases of 1 percentage point, absolute relative traffic changes of 50%, and peak increases of 0.25 seconds within each P50/P95/P99 series. A zero baseline permits absolute change only. A down target has instant up=0. In-flight requests and window increase estimates are instant vectors. |
| [Logs](../apps/incident-ingestion/src/analysis/logs.js) | `logsData.entries[]` has decimal timestampNs, severity, format, message, HTTP fields, labels, requestId, traceId, spanId and queryNames. | Use the inclusive start and exclusive end. Deduplicate physical entries across queries. Count ERROR, FATAL, CRITICAL or HTTP 5xx once per entry. Group by severity, method, route, status and message. Replace explicitly labeled IDs only when corroborated by the record. Skip pattern merging for omitted, redacted or potentially clipped messages. Keep first and last occurrences with original indices. |
| [Traces](../apps/incident-ingestion/src/analysis/traces.js) | `tracesData.traces[].spans[]` has trace and span IDs, parent IDs, service, operation, requestId, error, attributes, startTimeUnixMicroseconds and durationMicroseconds. Source and trace completeness are separate. | Deduplicate by trace and span. Require an in-window service anchor and retain related spans. Observed extent is latest end minus earliest start, converted to ms. Report min, mean, max and nearest-rank P95 across retained traces, errors and slow examples (at least 1,000 ms), missing parents and per-service operation counts, errors and maxima. |

For resolved or closed incidents, matrix samples after resolution remain in the overall summary and are excluded from incident statistics. Five-minute rolling rates and quantiles may include pre-onset traffic. Quantile sample means and peaks do not estimate a combined period percentile. Missing and sparse comparisons remain unavailable. Trace extent can include gaps and clock skew. Overlaps are never summed into request duration. These rules provide descriptive observations without statistical significance, critical-path or causal claims.

### Correlation, references and context size

[Correlation](../apps/incident-ingestion/src/analysis/correlate.js) indexes trace IDs and trace/span pairs. A matching pair refers to the span. A trace match alone refers to the trace, even if the logged span is missing. A conflicting trace ID blocks weaker joins. Without a trace ID, a unique span ID precedes a request ID. These weaker direct matches require the same service, compatible known routes and at most 15 seconds of separation. Request IDs shared by multiple traces in a service cannot establish a direct match. Other associations require an exact known service and route within that tolerance. A metric extremum can link to a log and a span. Each association carries its kind, reason and original references. Nearest-time searches examine only the two neighbors of a binary search in a sorted bucket. This bounds work and can miss a more distant compatible record.

JSON pointers such as `/metricsData/queries/0/series/0/samples/2`, `/logsData/entries/1` and `/tracesData/traces/0/spans/0` are relative to the original IncidentContext in the hashed revision. Use [resolveEvidence](../apps/incident-ingestion/src/analysis/identity.js) with the stored full result and matching snapshot. It verifies the collection and each referenced source hash before returning raw records. Handle these records as sensitive data. A changed source requires the earlier snapshot for historical resolution.

The input identity covers collection metadata, the selected incident fields including title and timing, all source data/status/error hashes and effective configuration. SHA-256 uses sorted object keys and original array order. Each digest rejects inputs above 64 MiB of compact JSON, one million nodes, depth 32 or 10,000 keys per object. Hashing includes skipped evidence. Analyzer defaults cap queries at 16 per source, series at 500, samples at 90,000, entries at 2,000, traces at 200, spans at 10,000 and groups at 100 per analyzer.

The [AI context](../apps/incident-ingestion/src/analysis/aiContext.js) keeps version and revision, safe incident and collection metadata, coverage, limitations, telemetry policy and omission counters. The metricsSummary array includes up to 16 series with valid samples, one per query before additional routes. Latest values include observation times. Missing period means are omitted and omittedMetricSeries counts eligible series that did not fit. This summary is independent of anomaly rules. It adds whole findings by descending priority with stable ties, then ranked correlations. Defaults allow 40 findings, 50 correlations and 24,576 bytes measured by UTF-8 encoding compact JSON. An impossible metadata budget fails before insertion. References never depend on optional context items. Omission counts cover generated candidates, while scan limits signal truncation without estimating unseen findings. Raw messages, arbitrary labels, titles, attributes and telemetry IDs stay out of this context. Selected validated IDs remain in the full analysis. Treat all evidence as untrusted data.

Log facts use fixed event names, HTTP descriptions and recognized exception or network error tokens. Loki normalization does not retain separate exception fields. Trace findings prefer a named failed span when available. Null operations remain unknown even if a route is available. Correlation facts come from the cited observations. A trace-only match cannot establish which span handled a log.

## On-demand root cause analysis

Run `npm run rca -- <evidenceAnalysisId>` only after approving the cost and external processing of that analysis. [Setup and verification](PROJECT_PROGRESS.md#milestone-18-verification) covers the command environment and evaluation plan. The [command](../apps/incident-ingestion/src/rca/command.js) has no webhook, worker, scheduler or remediation path. It prints identifiers, execution state, assessment when available, usage and a safe failure code. Exit codes are 0 for completed, 2 for usage and 1 otherwise. Review the stored report in an authorized session. Treat model prose as untrusted, including investigation suggestions.

### Evidence and assessment

The [executor](../apps/incident-ingestion/src/rca/execute.js) selects only the analysis ID, processor version, input hash, collection ID and AI context. It requires processor 1.1.0, context version 1 and matching revision metadata. The [prompt](../apps/incident-ingestion/src/rca/prompt.js) uses fixed instructions separate from a JSON input version 1. It includes coverage, limitations, window and onset, service, omission counts and allowlisted observations. Unknown free text, secrets, source identifiers, UUIDs and raw JSON pointers have no role in the request. Findings precede descriptive series and correlations. Only a whole prefix that fits is sent. The stored map links each supplied E1, E2, … to its source, AI context path and original references. Use the linked evidence analysis result and matching snapshot with `resolveEvidence` to check those references.

[Prompt 1.2.0 and response schema 1.0.0](../apps/incident-ingestion/src/rca/contracts.js) require a summary, assessment, symptoms, hypotheses, supportedConclusions, affectedServices, missingEvidence and recommendedInvestigations. Each claim has a statement and one to six distinct evidenceIds. Hypotheses add LOW or MEDIUM confidence. Strings are limited locally to 500 UTF-16 code units on a single line. All fields are required, extra fields are rejected, and at least one investigation is required. Only payment-service can be named as affected.

Projected log findings expose `firstObservedAt` and `lastObservedAt` in ISO 8601 UTC at the stored analysis's millisecond precision. The fields describe observed boundaries and carry the original evidence references. For conflicting observations the prompt asks for citations to each signal, an explicit statement of uncertainty, and checks of times, labels and query scope. An explanation offered as a hypothesis must carry that uncertainty in its wording.

The RCA projection derives metric scope from the allowlisted query name. Aggregate 5xx measurements carry a 5xx status group. Instant gauges carry an observation time when present, and evaluated window estimates carry that time plus the report's window bounds. An omitted series can leave the associated target-down finding without a timestamp. Source status and flags for incomplete, partial or truncated evidence are included independently. Local rules check exact timestamp and window wording in cited factual claims and reject selected status-specific trend, persistence and empty-source failure statements. Human review still evaluates relevance, temporal scope, causality and paraphrases.

| Assessment | Required interpretation |
| --- | --- |
| INSUFFICIENT | Identify missing evidence. No claims or affected services. |
| OBSERVATIONS | Cited symptoms or normal readings only. |
| HYPOTHESES | Cited symptoms, tentative explanations and missing evidence. |
| SUPPORTED | Cited symptoms and corroborated observations. Each conclusion cites at least two distinct sources among metrics, logs and traces. Any hypotheses still require missing evidence. |

Local validation enforces the closed schema, assessment rules, source diversity, citations and common overclaim checks. A valid ID establishes that an observation was supplied. Relevance, contradictory signals, wording and causal reasoning require human review.

### Provider and execution

Providers implement `generate` with a model, instructions, input, schema, output limit, timeout and attempt cap. The [OpenAI adapter](../apps/incident-ingestion/src/rca/openai.js) uses native fetch to the fixed [Responses endpoint](https://developers.openai.com/api/reference/resources/responses/methods/create), strict [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs), no tools, no redirects and `store: false`. Only the command process needs a key. This setting alone makes no guarantee about provider data retention. Automated tests inject a mock provider or substitute fetch.

The [pinned model](https://developers.openai.com/api/docs/models/gpt-5.4-mini) uses [o200k_base](https://github.com/openai/tiktoken/blob/main/tiktoken/model.py). The local tokenizer measures instructions, schema and input separately, adding 256 tokens for estimated framing. The byte-based fallback is conservative for the mock. The input budget is an estimate, separate from reported usage. The provider enforces max_output_tokens. Responses are capped at 256 KiB and deadlines include body reads. Only HTTP 429 rate rejections retry, with 250 and 500 ms backoff, honoring longer Retry-After values up to 2 s and stopping above that. Quota, authentication, refusals, incomplete replies, failed responses, malformed data and invalid output stop. No SDK retry layer runs.

SHA-256 binds the evidence ID and context content, actual projected input and instructions, schema, versions, evidence map, budget, provider, model and effective settings. PostgreSQL arbitrates inserts by unique request hash. Each guarded update is a single statement. No transaction remains open during provider I/O.

1. RESERVED holds a random token for 30 seconds. On another invocation, an expired reservation can be reclaimed twice. A third expiry ends in FAILED.
2. A conditional token and lease check switches to IN_FLIGHT before dispatch. Its lease covers all timeouts, up to two seconds per attempt for backoff and a 30-second margin. Contenders read the current state. A new invocation after dispatch expiry marks UNCERTAIN. A late owner cannot overwrite that decision.
3. COMPLETED stores validated output. FAILED stores a safe code. Timeout, transport errors, HTTP 408 or 5xx, unknown provider exceptions and ambiguous persistence yield UNCERTAIN. Reported token counts are stored when available. Attempt counts reflect known provider attempts and can be zero after interruption.
4. On a write exception the owner retries the same guarded final write once. If both fail it tries to record uncertainty. A lost commit acknowledgement cannot replace a committed result. An unavailable database can leave IN_FLIGHT for later expiry. Terminal states do not replay for the same identity. Inspect stored state and provider billing before considering a separately authorized new request. Changing the model or settings creates a different identity and can incur another charge.

### Gemini provider

`RCA_PROVIDER=gemini` selects the Gemini Developer API. Set `RCA_GEMINI_MODEL=gemini-3.8-flash` and supply `GEMINI_API_KEY` to the command process. The default provider remains OpenAI. One invocation uses a single provider, with no fallback. Provider and model participate in the request hash, so each provider can store its own report for the same evidence analysis.

The adapter calls the fixed `v1beta` generateContent endpoint with the key in the `x-goog-api-key` header and redirects disabled. It sends one candidate request, the Gemini-supported projection of the RCA schema as JSON response format, and LOW thinking. System instructions and projected telemetry remain separate. Local schema and citation validation applies to every candidate accepted by the adapter. [Model](https://aistudio.google.com/docs/models/gemini-3.8-flash) · [API reference](https://aistudio.google.com/api-reference/generate-content) · [Authentication](https://aistudio.google.com/docs/api-key) · [JSON schema support](https://aistudio.google.com/docs/structured-output#json-schema-support)

Gemini uses a UTF-8 byte estimate over the prompt, schema and evidence, with the same framing allowance. This estimate caps the local projection and may differ from Google's reported token counts. The adapter makes one kind of external call, generateContent. The executor stores the reported prompt and total tokens. Output tokens combine candidate and thinking counts, with the reported thinking subtotal in `thinkingTokens` when provided. [Token accounting](https://aistudio.google.com/api-reference/generate-content#UsageMetadata)

Gemini uses the shared 256 KiB response cap and request deadline. Prompt and candidate blocks, incomplete or missing candidates, invalid JSON, credential errors and explicit quota exhaustion end the request. HTTP 429 responses without an explicit terminal quota reason can retry within the existing attempt and delay limits, honoring Retry-After and Google RetryInfo when supplied. Timeouts, transport failures, HTTP 408 and 5xx use the existing UNCERTAIN behavior.

## On-demand remediation recommendations

Run `npm run recommend -- <rcaId>` in the ingestion app for a stored completed RCA. The command writes a versioned plan and prints its ID, version metadata, limitations and recommendations. Exit codes are 0 for a persisted plan, 2 for invalid arguments and 1 for an unavailable input, incompatible contract or database failure. It uses PostgreSQL only. The plan and each recommendation retain `executionAllowed: false`, and the plan's database CHECK constraint enforces it.

The [persistence service](../apps/incident-ingestion/src/remediation/persistence.js) reads the completed RCA, linked processor 1.1.0 analysis, current context, incident and latest firing alert start in a short REPEATABLE READ transaction. The [RCA contract check](../apps/incident-ingestion/src/rca/prompt.js) verifies the closed result schema and exact stored citation prefix against the linked AI context. Completed rows retain validation under their original prompt. The recommendation engine reads the assessment, cited IDs and the presence of declared gaps. Hypothesis confidence, RCA prose, telemetry text and arbitrary labels never supply targets or action parameters. The only target is the allowlisted `payment-service`, which must agree with the processed and current incident metadata.

### Action catalog and ranking

| Action type | Kind and risk | Applicability |
| --- | --- | --- |
| `INVESTIGATE_HTTP_ERRORS` | Read-only, low | Sampled aggregate 5xx rate or percentage increase, or a verified individual HTTP 5xx record |
| `INVESTIGATE_LATENCY` | Read-only, low | A processor latency spike or a slow observed trace |
| `CHECK_TARGET_REACHABILITY` | Read-only, low | A failed scrape. Check independent readiness and request behavior to assess service availability. |
| `RECONCILE_TELEMETRY` | Read-only, low | A zero sampled 5xx rate overlapping a 5xx event in a comparable scope, or mixed scrape readings |
| `VERIFY_EVIDENCE_COVERAGE` | Read-only, low | Missing, limited, stale or superseded evidence, or no actionable observation |
| `REVIEW_NORMAL_READINGS` | Read-only, low | A normal scrape or zero sampled 5xx rate without a competing finding or coverage issue |
| `PROPOSE_DISABLE_SIMULATED_ERROR` | Conditional, moderate | A payment-route 5xx rate increase still visible in the latest sample and a nearby observed POST 5xx |
| `PROPOSE_DISABLE_SIMULATED_LATENCY` | Conditional, moderate | A P95 increase still visible in the latest sample and a nearby slow POST payment span |

Each recommendation has a fixed action type, service, rationale, evidence references, risk, numeric priority and its components, prerequisites, expected outcome, validation criteria and approval requirements. The [catalog](../apps/incident-ingestion/src/remediation/catalog.js) fixes the base priority. Add 0, 3, 6 or 10 for LOW through CRITICAL incident severity. Engine 1.1.0 reports `ranking.evidenceSourceCount` for distinct observation source categories among the returned references, and `ranking.evidenceSourceBonus` for the points they contribute. The first category earns zero points and each additional category earns five. Multiple references from one category count once. Coverage references contribute zero. Historical engine 1.0.0 stored the same bonus as `ranking.evidenceSources`. Subtract 10 for limited or conflicting evidence and 20 for a conditional correction. Rank by descending score, then lower risk, then action type. The engine emits one recommendation per type, up to five by default and eight at most, with up to four references per recommendation. The CLI uses versioned defaults. Programmatic overrides may set a positive integer for recommendation count, evidence age or corroboration distance. The maximum age is 30 minutes and the maximum distance is 60 seconds.

### Evidence and correction policy

Observation references identify a linked evidence analysis, collection, source hash and snapshot JSON pointer. An optional RCA evidence ID connects the pointer to the original prompt map. Source digests are checked before reading referenced observations and a superseded source contributes no observation references. A coverage investigation can cite the linked processed result’s `/coverage` when raw observations are unavailable. References carry metadata only. Plan causality remains `UNCONFIRMED`, including when a proposal’s support is `CORROBORATED_OBSERVATIONS`.

Conditional proposals require a currently firing incident, a matching onset and a known current firing-alert start. Both observations must fall within the collection window and current lifecycle, with the first evidence expiring after 15 minutes by default. The observations must be within 30 seconds of each other by default and cited together through different direct sources in one supported RCA conclusion. A later normal sample, failed scrape, recognized conflict, changed evidence revision, failed source, coverage gap, truncation or omission, insufficient RCA, or a declared RCA gap prevents a proposal. Empty unrelated sources can coexist with usable independent observations. Conflicting readings trigger comparison of sample times, route, scope and labels. These fixed checks cannot enumerate every possible discrepancy.

The only proposals concern reversing an already enabled, confirmed synthetic fault on the isolated payment simulator. The owner must independently confirm the target, the live symptom, the fault’s contribution and the intended settings. A corrective proposal can be reviewed through a separate execution request. An expired plan stays in history.

### Plan identity and persistence

The SHA-256 key covers the RCA ID, engine, policy and catalog versions, effective configuration, RCA and evidence fingerprints, current incident and collection state, source revision match flags and effective freshness decisions. Wall-clock time affects eligibility at threshold crossings. Calls within the same eligibility period use the same identity. The [migration](../apps/incident-ingestion/prisma/migrations/20261217120000_add_incident_remediation_plan/migration.sql) adds a unique input hash and an indexed foreign key to the RCA. Insert with duplicate skipping, then read the winning row. RCA, evidence analysis, incident and original telemetry records are preserved. Each plan describes the committed read used to generate it, even if the incident or a collector updates before insertion. Retention and live PostgreSQL verification are documented with the [manual checks](PROJECT_PROGRESS.md#milestone-19-verification).

Milestone 18 implementation completed with 150 passing automated tests. Final live Gemini evaluation remains deferred after uncertain provider outcomes. Milestone 19 uses stored validated RCA output and has no dependency on additional provider calls.

## Human-approved simulator remediation

The `remediate` CLI and authenticated dashboard share request, approve, reject, execute, status and reconcile. These operations stay outside the webhook, context workers and recommendation command. Dispatch requires `REMEDIATION_EXECUTION_ENABLED=true` in the calling process. The service compares requester and approver names case-insensitively at approval and before execution, including for earlier approvals. CLI identifiers remain self-asserted. Restrict shell and database access separately. Simulator access uses a scoped bearer token on an isolated loopback or Compose network. [CLI usage and acceptance](LOCAL_OPERATIONS.md#human-approved-simulator-remediation)

An `IncidentRemediationExecution` links to the exact plan. Its deterministic ID covers the plan UUID, catalog action, fixed service and execution policy. The approval digest also binds the plan input hash, endpoint profile, simulator process, fault revision and expiry. Approval requires the displayed digest. Requests expire after at most five minutes and can expire earlier with their underlying evidence. A policy version or effective policy change invalidates the stored binding.

Request, approval and dispatch rebuild the selected recommendation from the current incident, alert and stored evidence. The executor checks the plan and source hashes, current firing lifecycle, evidence age, corroboration, coverage and newer snapshots, analyses, reports or plans. Only the two catalog fault-disable actions are eligible. The current fault must be enabled and its last modification must predate or coincide with the oldest corroborating observation. Before reserving a dispatch the execution service reads live fault state and requires a fresh payment symptom from Prometheus.

| State | Transitions and meaning |
| --- | --- |
| `REQUESTED` | An independent approver can approve or reject it. The next decision can record `EXPIRED`. |
| `APPROVED` | An approver can reject it before reservation. The next execution can record `EXPIRED`, `BLOCKED` or `EXECUTING`. Transient preflight failures can leave the approval available until expiry. |
| `EXECUTING` | The durable dispatch reservation holds the target. Completion records `APPLIED`, `BLOCKED` or `UNCERTAIN`. Read-only reconciliation can inspect a crashed reservation after its deadline and clock-skew allowance. |
| `UNCERTAIN` | The target remains reserved. Read-only reconciliation can confirm application or confirm that the approved revision stayed enabled through the dispatch deadline. |
| `APPLIED` | A separate authenticated read confirmed the disabled revision and matching execution receipt. Reconciliation can refresh the payment recovery observation. |
| `REJECTED`, `EXPIRED`, `BLOCKED` | Terminal decisions. `BLOCKED` records a failed safety check, an explicit simulator refusal, or a reconciled lack of effect. |

State changes and audit inserts commit together. The database guards transitions, approvals and immutable bindings. A partial unique index reserves the entire payment simulator across both fault types and endpoint profiles while an execution is `EXECUTING` or `UNCERTAIN`. External reads and writes run outside database transactions. The final database check happens before sending the request, across a separate trust boundary from the simulator's compare-and-set. [Additive migration](../apps/incident-ingestion/prisma/migrations/20261217180000_add_remediation_execution/migration.sql)

The simulator exposes fixed routes at `/api/remediation/faults/error` and `/api/remediation/faults/latency`. The write accepts a typed desired state of disabled, process identity, expected revision, execution ID and short dispatch deadline. The simulator checks the deadline and revision before touching state. Every manual or automated fault write advances that fault's revision. A restart changes process identity and resets in-memory faults and receipts. The scoped credential can read these two faults and disable them. Configuring either fault token also protects the legacy simulator fault routes with the distinct admin token. The simulator client refuses redirects, caps responses at 8 KiB and bounds each request to three seconds. URLs, route names and action parameters come from code and the endpoint profile. Telemetry and RCA text supply no executable input.

Once a reservation commits, the execution service sends at most one write request. A successful response supplies an acknowledgement. A separate read confirms whether the exact receipt and disabled revision are current. A timeout or persistence failure can leave application unknown. Reconciliation only reads external state and appends local audit events. A replacement or restart can erase the receipt and leave the target reserved indefinitely. Duplicate invocations can inspect that state without resending. The timeout, revision precondition and database guards limit duplicate effects across the two systems.

Prometheus queries are fixed to the Compose payment scrape instance and the `POST /api/payments` route. The simulator exports a per-process identity marker so a fresh scrape can be tied to the observed process. Policy 1.0.0 uses a 60-second window, at least three successful scrapes, and a minimum estimated volume of five requests. It checks a 5xx rate above 0.1 per second or a P95 above one second before dispatch, according to action type. Post-action observations use a window wholly after the change and a small clock-skew allowance. Until that window exists, recovery is pending. Missing telemetry, too little traffic, and a continuing symptom remain distinct from meeting the threshold. Recovery is a traffic-backed observation. Incident lifecycle and fault enablement remain under their existing controls.

## Verified incident memory

The [24.1 migration](../apps/incident-ingestion/prisma/migrations/20261228120000_verified_incident_memory/migration.sql) targets the existing private PostgreSQL database. Its migration role needs permission to install `vector` if absent. The extension and new tables commit together. Existing incident and audit rows remain untouched. Use a pgvector-capable server even when capture is off. Remote rollout requires separate approval.

`INCIDENT_MEMORY_ENABLED` defaults to false. Only the literal `true` on the private ingestion service or remediation CLI enables capture. Enable it consistently before dispatch and reconciliation, after migration. It grants no simulator, approval or dashboard permissions. There is no historical backfill. Earlier pre-action samples without scrape counts remain readable and ineligible.

1. The [execution service](../apps/incident-ingestion/src/remediation/executions.js) still performs simulator and Prometheus I/O outside transactions. A verified transition uses serializable isolation. Its guarded execution update, immutable APPLIED or RECONCILED event, [memory projection](../apps/incident-ingestion/src/memory/verified.js) and pending embedding commit together. A write failure rolls the transition back. Use the existing authorized reconciliation operation after interruption. It observes the simulator without dispatching a second action.
2. Capture requires a confirmed, matching disabled revision, distinct approval and current policy binding. Both payment windows must meet scrape freshness, health and volume requirements. The original symptom must exceed the threshold and the full post-change window must meet it. A status string alone is insufficient. The original plan must rebuild against compatible, unsuperseded evidence while its corroboration remains fresh. If the incident resolved after the action and no linked alert is firing, verification uses the approved firing timestamp and compares the rebuilt hash. This exception is unavailable to dispatch.
3. The immutable projection includes normalized route, metric, threshold, source categories, measured before/after observations and catalog validation steps. A SHA-256 fingerprint groups equivalent symptoms across executions. The content hash binds the projected facts. Foreign keys and an origin trigger tie each version to one incident, context, analysis, RCA, plan, execution and exact recovery event. Raw telemetry, arbitrary labels, model narratives, credentials and operators stay out of the projection. A supported finding and observed recovery leave causality unconfirmed.
4. A trusted database operator can append a single invalidation with an operator identifier and reason `INCORRECT`, `OBSOLETE` or `UNSAFE`. Never edit the historical row. The compatibility filter excludes invalidated versions and scopes by service, profile, schema, fingerprint, catalog and execution policy. Recheck before using any candidate. Old retrieval records remain available for audit.
5. The [embedding worker](../apps/incident-ingestion/src/memory/embeddings.js) runs separately on a trusted host. Each claim has one owner for 60 seconds. Publication checks the unexpired token, input hash and invalidation in one database write. A crash or unknown commit result leaves a READY row or a recoverable lease. The limit is three attempts. Inference failures back off for five and ten seconds. Missing installations defer work by a minute without consuming an inference attempt and stop that batch.

### Local embeddings and hybrid retrieval

Both commands require `INCIDENT_MEMORY_ENABLED=true`. They use the existing database configuration and trusted endpoint profile. They run independently of the HTTP server, recovery transaction and RCA pipeline. There is no public search API or automatic action. [Provisioning and verification](LOCAL_OPERATIONS.md#local-memory-operations)

The local CPU provider uses the [pinned MiniLM conversion](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9). Only explicit provisioning downloads files. The inference subprocess checks local digests, disables fetch, remote model resolution and caches, and receives no service credentials. Version 1 uses q8 weights with mean pooling and L2 normalization. Only finite 384-dimensional unit vectors are published. A new embedding space requires a new version and a separate evaluation. The [search document](../apps/incident-ingestion/src/memory/space.js) describes the normalized symptom from the verified catalog action. Each of the two supported symptom families shares a document. Neither model prose nor source payloads enter the encoder.

The [query validator](../apps/incident-ingestion/src/memory/evidence.js) reprocesses the latest stored evidence for a fresh firing payment incident. It verifies the input hash and result, checks alert timing and rejects missing references, target outages, conflicting readings and mixed symptoms. It repeats validation after inference. An optional bounded description can influence ranking or flag a contradiction. It cannot establish evidence, service scope or a fingerprint.

The [hybrid-1 retriever](../apps/incident-ingestion/src/memory/retrieval.js) scores each scoped memory once. It awards 0.50 for a matching metric fingerprint, up to 0.20 for PostgreSQL English full-text cover density with normalization 32 and up to 0.30 for nonnegative pgvector cosine similarity. Pending or failed vectors and missing local inference leave deterministic channels available. Incompatible READY vectors exclude their memory. Exact scans use a four-second statement timeout. The shortlist retains at most 32 contenders and 32 exclusions. Ties break by latest verification then ascending UUID. The default top-K is three, capped at ten.

Before ranking, the same query checks the linked plan's engine, recommendation policy and catalog versions, its execution prohibition, and the original assessment's completion and contract versions. An incompatible origin enters the exclusion sample without consuming a usable rank. The execution policy on the memory and the recommendation policy on the plan have independent versions. The worker repeats these checks before use because policies and invalidations can change between stages. [Lifecycle and retrieval evaluation](acceptance/milestone-24-4.md)

- `EXACT_MATCH` requires the matching fingerprint, complete coverage and a same-route metric above the execution threshold corroborated by an independent log or trace within 30 seconds. The [RCA worker](#memory-assisted-rca) independently checks eligibility before bypassing the provider.
- `SIMILAR_MATCH` lacks that proof. It needs the fingerprint, cosine of at least 0.40 or lexical score of at least 0.15, plus consistent observed symptoms. Similarity alone never enables reuse.
- `NO_MATCH` covers abstention and safe failure. Invalidation, inconsistent historical receipts or measurements, self-matches, incompatible versions and conflicting symptoms exclude candidates. A database failure returns no candidates. A retry starts a new request.

The [additive migration](../apps/incident-ingestion/prisma/migrations/20261228160000_hybrid_memory_search/migration.sql) adds an append-only decision record for each persisted search, including empty results. A repeatable-read transaction records the decision and selected retrieval rows together. The query hash covers evidence identity, terms and settings. Raw descriptions and vectors are omitted. An unavailable database cannot guarantee an audit write, so search returns no usable result on an uncertain commit.

## Data model and migration history

| Model | Identity and relationships |
| --- | --- |
| `Incident` | UUID, nullable unique `groupKey`, severity, lifecycle timestamps, nullable unique initial collection marker and pipeline eligibility. |
| `Alert` | UUID and unique fingerprint, latest lifecycle state, labels and annotations in JSONB |
| `IncidentAlert` | Unique incident/alert pair for the many-to-many relationship. Foreign keys cascade link deletion. |
| `AlertEvent` | Many events per alert. Stores received status, timestamp, and the original alert entry in JSONB. |
| `Outbox` | Many runs per incident, each with a unique `collectionId`, dispatch state, claim and retry metadata, and collection finalization status. |
| `IncidentContext` | Many snapshots per incident, each with a unique `collectionId`, window, finalization time, aggregate and per-source statuses, and per-source JSONB data and errors. |
| `IncidentEvidenceAnalysis` | Many analyses per context via collectionId. Unique collectionId, processorVersion and inputHash triple. Effective configuration, full result and AI context stored separately as JSONB. |
| `IncidentPipelineStage` | Deterministic stage identity with incident and collection foreign keys, input and result IDs, version, configuration, state, expiring claim and optional admitted RCA request hash. |
| `IncidentRootCauseAnalysis` | Many requests per evidence analysis via an indexed, deletion-restricted foreign key. Unique requestHash. Tracks assessment mode, optional retrieval provenance, versions, settings, budget, current evidence map, execution ownership, attempts, automatic dispatch, validated result, usage and failure code. |
| `RcaRequestBudget` | UTC date and durable count of reserved automatic provider HTTP attempts. |
| `IncidentRemediationPlan` | Many append-only plans per RCA via an indexed, deletion-restricted foreign key. A unique input hash identifies the engine, policy and catalog versions, effective configuration and input state. Plans store structured recommendations and an execution prohibition. |
| `IncidentRemediationExecution` | Many executions per plan via an indexed, deletion-restricted foreign key. Stores the deterministic ID, exact approval binding, operator metadata, reservation and observed outcomes. |
| `IncidentRemediationExecutionEvent` | Indexed, append-only audit history per execution. Stores operator, timestamp and structured transition details. |
| `IncidentMemory` | Immutable snapshot per execution and schema version. Indexed by incident and by scoped symptom fingerprint. |
| `IncidentMemoryInvalidation` | Append-only exclusion keyed by memory ID. |
| `IncidentMemoryEmbedding` | Durable work per memory and embedding version, with input hash, attempts, lease, failure code and nullable pgvector value. |
| `IncidentMemoryRetrieval` | Append-only query analysis, query hash, retriever version, selected memory and optional embedding version, rank, score and time. Unique rank and memory per request. |
| `IncidentMemorySearch` | Request ID shared with retrieval hits, query analysis, profile, versioned provider and model, vector status, decision and bounded candidate scores, ranks and exclusion reasons. |

Events, Outbox rows, and snapshots restrict deletion of their referenced parents. A shared collection UUID correlates an Outbox row and snapshot without a foreign key between them. The migrations create core tables, add group-based ingestion, add the Outbox, backfill the initial marker before allowing multiple Outbox rows per incident, and add context snapshots.

## Runtime configuration

Use `apps/incident-ingestion/.env.example` for variable names and defaults. `DATABASE_URL` is used by the runtime pool. `DIRECT_URL` is required by Prisma CLI configuration, even during client generation. The API and worker prefer IPv4 for the documented Docker/Neon connectivity workaround while retaining the hostname for TLS. Compose expects app-local `.env` files for ingestion/worker and the simulator. The simulator uses `PORT` and optional `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`; its default exporter points to Jaeger on the Compose network.

Compose supplies worker `REDIS_URL`, `PROMETHEUS_URL`, `LOKI_URL`, and `JAEGER_URL`. The optional root `.env.auto-rca` loads only into the worker for automatic RCA settings and credentials. The `PROMETHEUS_BASELINE_MS` and `PROMETHEUS_MAX_RANGE_MS` names are retained for compatibility and now configure the shared window. Timeout and result limits are listed in the app's environment example. The private stack binds published ports to loopback. Redis uses an internal worker network. Alloy collects application logs through Docker's syslog driver, removing the Docker Engine mount. The Vercel portfolio demo builds separately from the connected dashboard. The dashboard views share a read contract, with a same-origin authenticated proxy in connected mode and bundled synthetic evidence in demo mode. Demo approval and execution replay uses temporary browser state. [Environment example](../apps/incident-ingestion/.env.example), [deployment boundary](DEPLOYMENT.md)
