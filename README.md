# Signal | AI Incident Intelligence

Signal turns payment-service alerts into evidence-backed incident investigations. It collects metrics, logs and traces around the same incident window and links findings to their sources. A separate, human-approved workflow can disable a scoped fault in an isolated payment simulator and record the outcome.

[Hosted demo](https://signal-incident-intelligence.vercel.app/) | [Incident Memory](https://signal-incident-intelligence.vercel.app/memory) | [Run locally](#run-the-portfolio-demo) | [Architecture](docs/ARCHITECTURE.md) | [Release acceptance](docs/acceptance/milestone-24-6.md) | [Demo script and resume bullets](docs/PORTFOLIO.md)

## What Signal does

- Investigate incidents with linked alerts, a timeline, telemetry snapshots and expandable evidence citations.
- Preserve successful evidence when one collector fails. Show partial results, retry progress and uncertainty alongside complete results.
- Produce deterministic findings, validate optional RCA output against evidence, and generate policy-bound recommendations.
- Search Incident Memory for traffic-verified recoveries. Inspect why a current incident used fresh RCA, a historical comparison or a validated assessment with zero LLM calls.
- Require independent approval and separate execution confirmation for a simulator correction. Reconcile uncertain outcomes by checking receipts and recovery signals.

## Architecture

The private system runs with Docker Compose. PostgreSQL owns durable incident and pipeline state. Redis delivers context jobs through BullMQ. The Vercel portfolio build has a separate, static entry point and reads a bundled synthetic fixture.

```mermaid
flowchart LR
    subgraph Private["Private stack"]
        Pay["Payment simulator"] -->|metrics| Prom["Prometheus"]
        Prom --> AM["Alertmanager"] -->|authenticated webhook| API["Ingestion API"]
        API -->|incident + Outbox transaction| PG[("PostgreSQL")]
        PG --> Dispatch["Outbox dispatcher"] --> Queue["BullMQ / Redis"] --> Worker["Context worker"]
        Pay -->|logs| Alloy["Alloy"] --> Loki["Loki"]
        Pay -->|traces| Jaeger["Jaeger"]
        Prom --> Worker
        Loki --> Worker
        Jaeger --> Worker
        Worker -->|snapshots + stage handoff| PG
        PG --> Pipeline["Analysis, optional retrieval, RCA, recommendation"]
        Pipeline --> Policy["Policy and fresh human approval"]
        Policy -->|scoped correction| Pay
        Pay --> Receipt["Receipt and traffic-backed recovery"]
        Prom --> Receipt
        Receipt -->|verified memory and pending job| PG
        PG -->|due jobs| Encoder["Host MiniLM batch"]
        Encoder -->|384-dimensional vectors| PG
        Pipeline -->|stored results| PG
        UI["Connected dashboard"] --> Proxy["Same-origin proxy"] --> API
    end
    subgraph Public["Public portfolio"]
        Vercel["Vercel static assets"] --> Browser["Showcase and dashboard"]
        Fixture["Bundled synthetic fixture"] --> Browser
    end
```

### Backend workflow

```mermaid
flowchart LR
    A["Alert detected"] --> B["Persist incident and Outbox"] --> C["Dispatch and collect evidence"]
    C --> H["Analyze current evidence"]
    H --> I["Optional hybrid retrieval"]
    I --> D["Fresh, assisted or reused assessment and deterministic recommendation"]
    D --> E["Request and approve independently"]
    E --> F["Confirm and dispatch scoped action"]
    F --> G["Reconcile receipt and check recovery"]
    G -->|verified under traffic| M["Persist memory and queue local embedding"]
```

Retries reuse deterministic job and collection IDs. PostgreSQL leases and claim tokens fence stale workers, and stage results commit with their successors. Fault execution is opt-in and requires separate confirmation after approval. Reconciliation checks evidence of application and recovery without resending the change. [Design and trade-offs](docs/ARCHITECTURE.md#worker-operation-and-recovery) | [Simulator remediation](docs/ARCHITECTURE.md#human-approved-simulator-remediation)

## Technology stack

| Area | Tools |
| --- | --- |
| Dashboard | React, TypeScript, Vite, TanStack Query, Recharts, Tailwind |
| API and workers | Node.js, Express, Prisma, PostgreSQL, BullMQ, Redis |
| Incident memory | PostgreSQL full-text search, pgvector cosine similarity, Transformers.js and local MiniLM |
| Observability | Prometheus, Alertmanager, Grafana Alloy, Loki, Jaeger, OpenTelemetry |
| Runtime | Docker Compose for the private stack, Vercel for the static portfolio |

## Run the portfolio demo

Use Node.js 24.x and npm. Use these commands from the repository root.

```powershell
Set-Location apps/dashboard
npm ci
npm run build:demo
npm run preview:demo
```

Open the loopback URL printed by Vite. The showcase starts at `/` and the dashboard is at `/dashboard`. Use **Incident memory replay** to compare four simulated decisions. Open `/memory`, search for `5xx`, then choose **Exact reuse** or **Similar match**. Follow the current citations and compare them with the separate historical record.

The demo uses curated test evidence, reconstructed timestamps and samples, and mocked RCA. The replay's approvals and executions are temporary browser interactions. The build needs no backend, database, provider key or credentials. [Vercel configuration and preview checks](docs/DEPLOYMENT.md#vercel-release-steps)

## Run the private stack

Use Docker Compose and an isolated PostgreSQL database with the repository's migrations applied. Configure the ingestion and simulator app environments from their `.env.example` files, then run these commands from the repository root.

```powershell
node scripts/configure-local-security.mjs
node scripts/configure-dashboard.mjs
docker compose --profile dashboard config --quiet
docker compose --profile dashboard up -d --build
```

Open [the connected dashboard](http://127.0.0.1:5173). External RCA and remediation writes are opt-in. Use the [private operations guide](docs/LOCAL_OPERATIONS.md) for database setup, dashboard accounts, recovery commands and isolated remediation checks.

## Verified results and limitations

The [local 24.4 evaluation](docs/acceptance/milestone-24-4.md) classified 24/24 controlled cases correctly, with 10 required abstentions and zero unsafe exact matches among 20 ineligible cases. Median retrieval was 1.13 seconds across two payment symptom families. The encoder and database ran locally. Mocked provider calls cannot establish production latency or savings.

The connected dashboard reads existing records through [authorized read-only endpoints](docs/ARCHITECTURE.md#connected-dashboard). Capture and automated retrieval remain [opt-in](docs/LOCAL_OPERATIONS.md#local-memory-operations). In the [24.6 simulator run](docs/acceptance/milestone-24-6.md), a corroborated recurrence used zero mock provider calls. A fresh approval was still required. The public replay uses simulated records.

| Check | Release result |
| --- | --- |
| Hosted portfolio | [Original hosted acceptance](docs/acceptance/milestone-23-4.md) covered offline replay, deep links, HTTPS headers and CSP. |
| Automated regression | 61 dashboard, 265 ingestion, 3 simulator and 7 configuration and fixture tests passed |
| Browser | Standalone and connected Chrome suites passed, including nine axe scans across viewport and theme states. |
| Database and build | Clean install and upgrade passed. Neon reached 14 migrations with 154 historical rows preserved. Both production builds and Compose checks passed. |
| Release security | Redacted secret scans, five npm lockfile audits and local static bundle, routing and CSP checks passed |

Initial hosted loads require access to Vercel to download the static assets. Preview deployment protection, hosted performance across regions, a fresh live private Compose smoke and container-image scans remain outside the verified scope. Final live Gemini evaluation remains deferred. The public demo uses mocked RCA, and the private remediation catalog is scoped to the payment simulator. [Local acceptance details](docs/acceptance/milestone-23-3.md) | [Project progress](docs/PROJECT_PROGRESS.md)
