# Milestone 24.6 release acceptance

## Simulator exercise

Two isolated payment simulators used separate Prometheus, Alloy, Loki and Jaeger instances and shared a disposable PostgreSQL database with pgvector. The test harness submitted synthetic firing notifications twice and delivered collection jobs directly to the durable processor twice. Payment requests, fault controls, all three collectors, policy checks, database writes and MiniLM inference were real. The harness supplied the reviewer and requester identities and an immediate mock RCA provider. This exercise excluded Alertmanager forwarding and Redis transport.

Prometheus scraped every three seconds. The test excluded administrative routes from payment metrics and used a 45-second baseline for latency. The initial request rejected self-approval. A separate reviewer approved the scoped latency correction. The first receipt left recovery pending and memory empty. After 70 seconds of continued traffic, the one-minute windows showed payment p95 falling from 2.418 s to 0.00475 s with 20 scrapes each. Two concurrent batch runners claimed one job in total and produced one 384-dimensional embedding in 511 ms elapsed.

| Local observation | Decision | Mock calls | Retrieval ms | RCA ms |
| --- | --- | ---: | ---: | ---: |
| First latency incident | Fresh, empty memory | 1 | 89 | 60 |
| Slow traces, falling p95 | Assisted with historical context | 1 | 612 | 149 |
| Corroborated latency recurrence | Reused with current evidence | 0 | 626 | 61 |
| New HTTP error | Fresh, no compatible memory | 1 | 619 | 71 |

The first recurrence attempt produced a genuine similar match. Its p95 fell from a 1.92 s baseline peak to 1.53 s, so an exact-match assertion in the harness was incorrect. A second simulator with clean telemetry established the required increase. Its unapproved request could not execute, rejected the previous approval digest and rejected self-approval. The final database check confirmed all four routes and attempt counts, 16 completed stages, one approved correction and one new unapproved request.

Each timing is a single local stage observation. The separate [controlled dataset](milestone-24-4.md) again produced 24/24 correct results, four exact, ten similar, ten required abstentions and zero unsafe reuses in 20 ineligible cases. Retrieval median and p95 were 571 and 693 ms in this run. The corpus covers two payment symptoms. Neither experiment measures production accuracy, remote provider latency or billing.

## Database release

The disposable PostgreSQL 17.12 checks covered a clean install, a 12-to-14 migration upgrade preserving nine historical fixtures and a second deploy with nothing pending. The private target used PostgreSQL 18.7 and pgvector 0.8.7. Both client sockets authenticated the expected hosts over TLS 1.3.

An encrypted [logical recovery archive](../LOCAL_OPERATIONS.md#memory-release-recovery) captured the 17 application tables, migration ledger, original SQL and sequence metadata. Reconstructing typed rows from the export reproduced the original hashes. The saved archive decrypted byte for byte. A full restore and a managed Neon branch were outside this check.

Prisma deployed only `20261228160000_hybrid_memory_search` and `20261228200000_pipeline_memory_rca`. All 14 ledger entries matched, status was current and the Prisma schema diff was empty. Comparing every original column preserved 154 rows including 26 incidents and 14 RCAs. All older RCAs defaulted to fresh with no memory links. A pooled read verified empty memory tables and pgvector cosine 1 for a local MiniLM vector against itself. The enabled host batch claimed zero jobs. No simulated incident was written to Neon.

## Release checks

- Passed 265 ingestion, 61 dashboard, three simulator and seven configuration and fixture tests. Coverage includes concurrent claims, lost acknowledgements, stale evidence, retrieval failure, invalidation, prompt injection and uncertain dispatch.
- Both production builds, both local Chrome suites, nine axe checks, public artifact checks and both Compose configurations passed. Five lockfile audits and redacted secret scans passed.
- The [portfolio](https://signal-incident-intelligence.vercel.app/) ships only static assets. Check the memory architecture panel, guided replay, [search](https://signal-incident-intelligence.vercel.app/memory), evidence links, HTTPS headers and blocked API access on the production alias after the GitHub deployment. Private configuration, model files, test databases and recovery data stay outside the bundle.
