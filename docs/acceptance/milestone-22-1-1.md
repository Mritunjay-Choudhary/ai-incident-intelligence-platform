# Milestone 22.1.1 live pipeline acceptance

The December 21, 2026 run used the `m221accept2` Compose project, disposable PostgreSQL 17 database `m221_pipeline`, and two automatic RCA worker replicas. The worker uses the production pipeline with a local mock provider injected at startup. The worker network was internal, and provider credentials were absent. The dashboard was read-only. [Reproduction commands](../../scripts/m221/README.md)

## Primary incident

Healthy payments established a baseline, then error injection returned HTTP 500 on ordinary payment requests. The existing `HighPaymentServiceErrorRate` rule fired and Alertmanager delivered it to ingestion. The primary recommendation committed **20.289 seconds** after Outbox creation and **30.325 seconds** after the alert's firing timestamp. The mock includes an intentional 18-second delay.

All times below are UTC. Stage durations include the wait for the worker to claim the persisted stage.

| Step | Persisted time | Duration |
| --- | --- | --- |
| Simulator fault enabled | 17:34:35.326 | |
| Prometheus rule pending | 17:35:33.160 | Firing rule held for 60 seconds |
| Prometheus rule firing | 17:36:33.160 | 117.834 seconds from fault activation |
| Outbox created | 17:36:43.196 | 10.036 seconds from firing |
| BullMQ enqueue acknowledged | 17:36:43.402 | 0.206 seconds from Outbox creation |
| Context finalized | 17:36:43.703 | 0.507 seconds from Outbox creation |
| Evidence analysis completed | 17:36:45.330 | 1.610 seconds |
| Validated mock RCA completed | 17:37:03.397 | 18.064 seconds |
| Recommendation completed | 17:37:03.485 | 0.086 seconds |

The snapshot window was 17:31:33.160 to 17:36:43.408. The collector recorded all three sources as `SUCCESS` and the snapshot as `COMPLETE`. The stored evidence includes nine metrics queries, seven positive 5xx samples, 378 payment error logs and 100 error spans across 50 traces. All three source hashes matched the analysis revision and all 42 distinct pointers in the RCA evidence map resolved. The stored limitations cover sampled logs, incomplete traces, and the available baseline and incident samples. [Evidence checks](../../scripts/m221/evidence.mjs)

| Database record | ID |
| --- | --- |
| Incident | `d3010710-d8c8-467f-925b-5ff3d701ae0a` |
| Outbox | `91997009-b9e8-4eda-81a8-d90d96cd0a10` |
| Collection | `a67122a4-d7ce-4810-94a9-59ef3b93848f` |
| BullMQ job | `context-a67122a4-d7ce-4810-94a9-59ef3b93848f` |
| Snapshot | `b9a1eb28-620f-44a6-a667-215062de46ad` |
| Analysis | `314cd19e-e335-425f-b982-01921a315740` |
| RCA | `9f60179c-553d-4a6b-8117-c2f54bd87e3b` |
| Recommendation | `db7dfc29-fdc0-45db-bcf6-5437600868c3` |

At insert time, PostgreSQL recorded the same transaction identifier for each successor, its predecessor result and the predecessor status write. These were transaction 830 for context to analysis, 832 for analysis to RCA, and 836 for RCA to recommendation. Recommendation completion and plan insertion shared transaction 838. [Database audit](../../scripts/m221/audit.sql)

The first firing webhook was persisted at 17:36:43.182. The simulator returned to baseline at 17:37:05.883. Prometheus and Alertmanager were observed inactive at 17:38:33.336, and the first resolved webhook was persisted at 17:38:43.186. The traffic runner stopped at 17:38:43.511 after 528 payment requests. A final baseline read verified that error injection and latency injection were both off, with zero configured delay.

## Safety and retry cases

| Case | Live result |
| --- | --- |
| Duplicate delivery and BullMQ job | Replayed the resolved webhook and retained job twice. The alert kept one firing event and five resolved events, including the original resolution. The snapshot, analysis, RCA, recommendation, Outbox and all stage rows were unchanged. Redis held six completed context jobs for the six distinct dispatched collections, with zero failures and zero active jobs. |
| Concurrency | Simultaneous Alertmanager groups `M221CapacityA` and `M221CapacityB` both completed. PostgreSQL recorded a maximum of one active automatic RCA across both replicas. B recorded three capacity deferrals before A released its slot. |
| Durable budget | After both workers restarted, `M221Quota` (`38966fcf-e4d5-4d3c-acf7-bc94fa634a67`) completed context and analysis, then deferred until 00:00 UTC December 22. It received no provider admission. The ledger still showed three reserved attempts. Every admission and its charge shared a transaction. |
| RCA disabled | With the usual default-disabled worker policy, `M221Disabled` (`601ed385-3c85-4912-8505-9fe332780b20`) completed analysis and recorded `SKIPPED` at RCA. It had no RCA or recommendation artifact. |
| Historical incident | The pre-migration seed (`22110000-1000-4000-8000-000000000001`) stayed ineligible through two duplicate firing deliveries. The existing collection path ran once and recorded a snapshot. It had zero automatic stages. |
| Remediation boundary | Three recommendations were persisted. The execution and remediation audit-event tables both contained zero rows. |

Chrome verified the persisted pipeline on the isolated dashboard. The completed case showed the linked recommendation, and the quota and disabled cases showed the recorded RCA outcome. All three had zero execution records. [Completed](../screenshots/milestone-22-1-1/success.png), [RCA disabled](../screenshots/milestone-22-1-1/disabled.png), [Quota deferred](../screenshots/milestone-22-1-1/quota.png)

The first isolated attempt used a mock response that omitted a required investigation item. The worker correctly persisted `FAILED` with `invalid_output` and produced no recommendation. Focused tests now check the mock's response contract and timing requirements. The first project was stopped and its records retained. The second run used fresh PostgreSQL and Redis volumes.

## Verification and retained environment

Passed 220 backend tests, 42 frontend tests, five configuration tests and two acceptance mock tests. The headless Chrome fixture suite, TypeScript, the production build, Prisma validation, native schema drift comparison, both standard Compose profiles, isolated Compose validation, Prometheus rules, Alertmanager routing, and `git diff --check` also passed.

The main alert came from real sandboxed payment traffic. The capacity, quota and disabled cases used synthetic alerts sent through the isolated Alertmanager. Provider behavior was supplied by the local mock. The final live Gemini evaluation remains deferred.

The second project's workers were stopped after the run to preserve the deferred state. The volumes `m221accept2_postgres-data` and `m221accept2_redis-data` retain the audit, result and queue records. The dashboard remains readable at `http://127.0.0.1:15173`.
