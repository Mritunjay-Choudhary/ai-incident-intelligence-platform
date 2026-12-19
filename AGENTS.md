# Repository instructions

This project turns Alertmanager notifications into persisted incidents and collects observability evidence for investigation. The payment simulator provides controlled faults and telemetry. The stack uses Node.js and Express, PostgreSQL (Neon) via Prisma and `pg`, Redis and BullMQ, Docker Compose, and Prometheus, Alertmanager, Alloy, Loki, Jaeger, Grafana, and OpenTelemetry.

- [Architecture and runtime configuration](docs/ARCHITECTURE.md)
- [Progress, verification, and next milestone](docs/PROJECT_PROGRESS.md)
- [Architecture decisions and trade-offs](docs/DECISIONS.md)

## Repository boundaries

| Path | Responsibility |
| --- | --- |
| `apps/incident-ingestion/src/{routes,services,config}/` | Webhook validation, transactional alert and incident persistence, database access |
| `apps/incident-ingestion/src/{queue,workers}/` | Outbox dispatch, BullMQ processing, source collection, snapshot persistence |
| `apps/incident-ingestion/prisma/`, `apps/incident-ingestion/src/generated/prisma/` | Schema, migration history, and generated client. Regenerate the client through the package script. |
| `apps/incident-ingestion/test/` | Node test runner suites with dependency substitutes |
| `apps/simulator/payment-service/` | Simulated payments, fault injection, metrics, logs, and tracing |
| `docker-compose.yml`, `monitoring/` | Service topology and observability configuration |

Use JavaScript ESM and explicit relative `.js` imports in runtime code. Follow the app's existing conventions and keep HTTP validation, persistence, dispatch, collection, and evidence merging in their existing layers. Reuse injectable dependencies such as the Prisma client, clock, and fetch for focused tests. Keep unrelated changes out of the assignment.

## Safety and reliability

- Treat webhooks and telemetry as untrusted inputs. Validate at boundaries, use parameterized SQL, bound external requests and data sizes, and keep credentials, authorization headers, sensitive payloads, and real environment values out of logs, fixtures, docs, and diffs. Keep backend endpoints in trusted configuration and scope queries to supported services.
- Preserve atomic incident and Outbox writes, lifecycle ordering, stable alert row lock order, and the one-time initial collection marker. Use database uniqueness and guarded writes for concurrent callers. Preserve append-only alert events and compatibility with older rows.
- Assume queue delivery can repeat. Preserve deterministic job identity, claim-token checks, and idempotent snapshots keyed by `collectionId`. Keep external calls outside database transactions. Keep retries bounded where the operation has an attempt budget and verify recovery after failures between enqueue and acknowledgement.
- Preserve successful evidence when an independent query or source fails. Distinguish empty data, partial results, and failures. Throw for failures that should trigger job retry and record source failures that can be persisted as evidence. [Current retry and failure behavior](docs/ARCHITECTURE.md#context-collection)
- Require explicit approval before applying remote database migrations or performing destructive operations, including resets, dropping data, or deleting volumes. Use an isolated disposable environment for integration checks and confirm its target before writes.

## Parallel execution

- Assign one owner per writable file or path and state the expected interface and verification before dispatch. Use isolated worktrees when available. Preserve concurrent edits and report overlaps to the coordinating agent before touching a shared file.
- For the collector milestone, Loki owns `apps/incident-ingestion/src/workers/lokiLogsCollector.js` and `apps/incident-ingestion/test/lokiLogs.test.js`. Jaeger owns `apps/incident-ingestion/src/workers/jaegerTracesCollector.js` and `apps/incident-ingestion/test/jaegerTraces.test.js`. These are proposed paths for new files.
- The coordinating agent owns shared window and result contracts, worker wiring, snapshot merging, integration tests, and any in-scope configuration, schema, or documentation edits. Agree on the contract first, review each collector independently, then integrate and run combined checks. [Milestone acceptance checks](docs/PROJECT_PROGRESS.md#next-milestone-loki-and-jaeger)

## Verification and definition of done

Investigate, implement, test, and fix routine failures independently within the assigned scope. From `apps/incident-ingestion/`, use Node 24+ and `npm test`. The script regenerates and compiles the Prisma client. Use local placeholder connection settings for this suite, including `DIRECT_URL` for Prisma configuration. Use `docker compose config --quiet` for Compose changes without printing resolved environment values. Run `git diff --check` and inspect the final diff, including new files.

A task is done when its normal entry point works, relevant tests pass, and existing callers and stored data remain compatible within the requested scope. Verify duplicate delivery, retry, concurrency, and partial failure paths affected by the change. Update the relevant reference when behavior or status changes. Report the checks run, their results, any unverified live behavior, and outstanding issues.

## Subagent Workflow

For complex tasks, use specialized subagents when
parallel execution improves development speed.

Available agents:
- backend: Backend and database implementation.
- frontend: UI and frontend integration.
- reviewer: Code correctness, security and reliability.

The main agent must:
- Define shared contracts and file ownership.
- Delegate independent tasks in parallel.
- Prevent conflicting modifications.
- Integrate subagent results.
- Run final verification.

Avoid subagents for small or sequential tasks.