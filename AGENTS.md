# Repository instructions

This project turns Alertmanager notifications into persisted incidents and collects observability evidence. The payment simulator provides controlled faults and telemetry.

- [Architecture and runtime configuration](docs/ARCHITECTURE.md)
- [Progress, verification, and next milestone](docs/PROJECT_PROGRESS.md)
- [Architecture decisions and trade-offs](docs/DECISIONS.md)

## Context and search

- Use the installed `codebase-memory` skill for structural exploration. Target the relevant symbols, use shallow traces when needed, and batch coverage checks for evidence paths. Keep coverage findings and continuation markers in view, and verify reported gaps with scoped source reads.
- Use path-scoped `rg` for literals and configuration. Find the relevant heading in architecture, progress, or decision docs and read that section. Reuse verified findings within the task.
- Exclude `src/generated/prisma/`, `node_modules/`, build outputs such as `dist/`, `build/`, `.next/`, and `coverage/`, and large logs such as `logs/` and `*.log*` from routine searches. Start with the Prisma schema, migrations, or call sites. Read generated code or logs only when relevant and limit the excerpt.
- Use medium reasoning for routine tasks and high reasoning for security, concurrency, and complex architecture work.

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

- Use specialized subagents when independent work can proceed in parallel and the benefit justifies the coordination. Keep small or sequential tasks with one agent.
- Agree on shared contracts before dispatch. Assign one owner per writable file or path, use isolated worktrees when available, preserve concurrent edits, and report overlaps before touching shared files. The coordinating agent owns shared integration, reviews each contribution, and runs combined verification.
- Keep milestone and subagent handoffs to the objective, owned paths, relevant contracts and references, acceptance checks, and open issues. Link to existing project context and pass only the findings needed for the assignment.

## Verification and definition of done

Investigate, implement, test, and fix routine failures independently within the assigned scope. From `apps/incident-ingestion/`, use Node 24+ and `npm test`. The script regenerates and compiles the Prisma client. Use local placeholder connection settings for this suite, including `DIRECT_URL` for Prisma configuration. Use `docker compose config --quiet` for Compose changes without printing resolved environment values. Run `git diff --check` and inspect the final diff, including new files.

A task is done when its normal entry point works, relevant tests pass, and existing callers and stored data remain compatible within the requested scope. Verify duplicate delivery, retry, concurrency, and partial failure paths affected by the change. Update the relevant reference when behavior or status changes.

Report checks run, exit status and test totals where available, unverified live behavior, and outstanding issues. Keep full logs local. Read and report only relevant failure excerpts, with secrets, real environment values, and sensitive payloads removed.
