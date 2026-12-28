# Incident memory verification

## Scope

Local verification used Node 24.21.0 on Windows x64, disposable PostgreSQL 17.12 with pgvector 1.0.0 on loopback and the explicitly provisioned [MiniLM runtime](../../apps/incident-ingestion/local-embeddings/README.md). All vectors, SQL ranking, transactions, claim checks and assessment validation ran locally. The tests injected synthetic telemetry, simulator responses and an immediate mock RCA provider. They delivered queue jobs directly to the durable processor. No production data, live AI calls or remote migrations were involved.

## Retrieval

The [independent set](../../apps/incident-ingestion/fixtures/memoryCases.js) defines 24 labeled cases from synthetic measurements, event times, methods, routes and descriptions. The corpus contained one verified payment error memory and one verified latency memory. A case passed only if the classification and first memory ID matched the label, or if a required abstention returned no hit. Ranking was scoped by the observed symptom. The language score alone cannot establish the correct class.

| Cases | Correct | Exact | Similar | Abstained |
| --- | ---: | ---: | ---: | ---: |
| Corroborated positives | 4/4 | 4 | 0 | 0 |
| Negatives | 6/6 | 0 | 0 | 6 |
| Ambiguous | 6/6 | 0 | 2 | 4 |
| Single-source paraphrases | 8/8 | 0 | 8 | 0 |
| Total | 24/24 | 4 | 10 | 10 |

**Unsafe reuse was 0/20** on cases ineligible for exact reuse. All four exact decisions selected the correct memory. The retriever abstained on 10/24 queries, covering 10/10 required abstentions. The two ambiguous comparisons had a metric fingerprint without timely corroboration. Mixed symptoms, contradictory measurements and descriptions pointing at the opposite symptom all abstained. Each paraphrase used a real vector without a fingerprint. These are controlled regression results for two symptom families. They do not establish production accuracy.

The [earlier controls](../../apps/incident-ingestion/fixtures/memory.js) also passed separately. All eight paraphrases ranked the right memory first and had higher cosine for the intended symptom. Three fell below the lexical cutoff. Both exact controls and all four abstentions passed. The two sets are reported separately to avoid counting repeated observations as independent evidence.

## Local timing

Elapsed time uses the monotonic process clock and nearest-rank percentiles. Retrieval starts after storing the analysis and ends when the search and selected hits have committed. It includes evidence checks, local inference when used, ranking and persistence. Measurements include process startup for each encoder call.

| Retrieval group | Samples | Median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| Independent set | 24 | 1128.3 | 1260.2 |
| With local inference | 16 | 1141.1 | 1297.1 |
| Rejected before inference | 8 | 32.1 | 36.2 |

The two corpus embeddings took 1018.2 and 1089.7 ms. Their batch took 2158 ms including database work. The separate lifecycle embedding took 1286.9 ms and its full single-job batch took 1317.5 ms.

The [lifecycle run](../../apps/incident-ingestion/fixtures/memoryPipeline.js) measured each route once. Each stage includes claiming work, processing, durable publication and reading the saved result. Times exclude idle polling and queue waits. Prompt size counts UTF-8 bytes of instructions, JSON input and serialized output schema passed to the mock. Zero bytes means no provider request. Reuse still builds and validates the current evidence map locally.

| Incident | Assessment | Retrieval (ms) | RCA (ms) | Mock calls | Prompt bytes |
| --- | --- | ---: | ---: | ---: | ---: |
| Initial error, empty eligible history | FRESH | 94.4 | 87.9 | 1 | 7480 |
| Corroborated recurrence | REUSED | 1129.2 | 58.8 | 0 | 0 |
| Logs alone | ASSISTED | 1349.5 | 143.1 | 1 | 6850 |
| New latency symptom | FRESH | 1170.3 | 63.8 | 1 | 7568 |

The novel case was new to the lifecycle corpus. Only the error recovery was eligible. The assisted case had fewer current observations than the fresh cases. These differences preclude interpreting the byte counts as prompt savings. No production latency, token bill, throughput or cost estimate is inferred from the mock.

## Reliability and security

- Duplicate Alertmanager payloads and repeated collection deliveries produced one Outbox row, one collection and three source reads. Fresh RCA produced a plan, an independent reviewer approved it and the operator dispatched once. Capture waited for the post-action window and verified traffic. The new incident used the resulting embedded memory with fresh evidence and a new plan.
- The recurrence could not execute while awaiting approval. It rejected the historic digest and self-approval, required a new reviewer and blocked execution when the source was invalidated after approval. The simulator received no second write. Separate authorization tests covered role restrictions, exact revision review and explicit dispatch.
- The assisted prompt excluded historical prose, identifiers and injected instructions. A mock returning citations from a different assessment failed validation, retained its reserved attempt budget and scheduled no recommendation. A shifted current metric pointer resolved only against the current collection.
- An obsolete historical plan previously occupied the top rank before RCA rejected it. Retrieval now excludes incompatible origins before ranking. Tests checked both a valid lower-ranked alternative and policy retirement between retrieval and RCA.
- Fault injection covered interrupted search, rollback after successor creation, abandoned claims, duplicate and concurrent workers, stale embedding publication, missing models, failed inference, retries, revocation and ambiguous provider outcomes. Lease expiry and interrupted writes simulated crashes. The suite did not interrupt a production process.
- Continued errors despite confirmed application and sufficient traffic produced neither memory nor an embedding. Tests also rejected pending windows, insufficient traffic, unavailable metrics, stale or mismatched observations, uncertain application and no effect.

## Regression and reproduction

Follow the [local verification recipe](../LOCAL_OPERATIONS.md#local-memory-operations) with a fresh pgvector instance. The opt-in run prints the corpus, independent cases and lifecycle measurements without raw prompts or credentials.

The full ingestion suite passed 263 tests with zero skips. The simulator passed 3 tests, configuration passed 5 and the dashboard passed 56. Both Chrome checks passed using existing builds on loopback. All four npm audits reported zero known vulnerabilities at verification time. The database checks included clean deployment, legacy migration rollback and retry, preserved historical execution and audit records through all memory migrations, default fresh assessments without backfill, read-only demo grants and zero Prisma drift.

Before any rollout, repeat with a broader independently labeled corpus and larger histories under representative concurrency. Provider latency, live telemetry behavior and hosted database performance remain unmeasured. Memory remains disabled by default.
