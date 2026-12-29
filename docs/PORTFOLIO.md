# Portfolio materials

## Resume bullets

- Verified incident reuse with real simulator traffic, Prometheus, Loki, Jaeger and local MiniLM. A corroborated recurrence skipped the mock RCA provider, while fresh approval remained mandatory. [Acceptance results](acceptance/milestone-24-6.md)

- Built a searchable incident memory dashboard backed by PostgreSQL and pgvector. Verified 24/24 controlled retrieval decisions across two payment symptoms with zero unsafe exact matches in 20 ineligible scenarios. [Evaluation limits](acceptance/milestone-24-4.md)

- Built a Node.js incident intelligence platform and React/TypeScript dashboard that turn Alertmanager notifications into persisted incidents and correlate Prometheus metrics, Loki logs, and Jaeger traces in a shared evidence window.
- Implemented a transactional PostgreSQL Outbox and BullMQ delivery with deterministic job IDs, lease fencing, and bounded retries that preserve successful evidence during partial failures.
- Designed an audited simulator remediation workflow with independent approval, explicit execution confirmation, and receipt-based reconciliation for uncertain outcomes.
- Built and verified a public React portfolio on Vercel with a sanitized fixture, mocked RCA, and browser-only remediation replay. Tested hosted deep links and confirmed that dashboard search and replay work after disconnecting the browser.

Optional quantified bullet for an engineering-focused resume:

- Verified alert processing through two persisted recommendations in 22.862 seconds from Outbox creation in an isolated Compose smoke test using an offline RCA fixture. The same run confirmed that replayed jobs preserved the existing artifacts. [Verification](PROJECT_PROGRESS.md#milestone-2226--final-reliability-acceptance)

## Incident memory walkthrough

Open the [Signal showcase](https://signal-incident-intelligence.vercel.app/) or [run the portfolio locally](../README.md#run-the-portfolio-demo). The browser uses a bundled dataset. The simulator measurements in the acceptance report are a separate experiment.

1. In **Incident memory replay**, compare **First occurrence** and **Recurrence**. Explain why verified recovery and new corroboration permit a new assessment without calling the provider. The replay uses simulated calls.
2. Select **Similar symptoms** and **Novel incident**. The former supplies a small comparison to the provider. The latter omits history entirely. Both require fresh analysis of current evidence.
3. Follow **Explore incident memory**, search for `5xx` and inspect the invalidated record. Open **Exact reuse** to see a high-scoring excluded candidate alongside the selected one. Follow **Review current citations**, then **Historical source** to explain the separate evidence chains.
4. Open **Similar match**. A cosine of 0.96 in this simulated example cannot replace independent corroboration. Show the remediation plan and the fresh approval requirement. Close with the measured local results in **Verification** and their two-symptom scope.

## 75-second project demo

Open the [hosted Signal demo](https://signal-incident-intelligence.vercel.app/) in a clean browser window. Keep the demo provenance labels visible and use the browser replay throughout the recording. The local build is also suitable for recording. [Local demo instructions](../README.md#run-the-portfolio-demo)

| Time | On screen | Narration |
| --- | --- | --- |
| 0:00–0:12 | Open the showcase and pause on the checkout example. | “When checkout fails, responders have to piece together alerts, logs, and traces. Signal links that evidence to a single incident. This demo uses a reconstructed case from isolated tests.” |
| 0:12–0:27 | Open **Architecture**, select **Collect**, then select **Redis / BullMQ**. | “An authenticated Alertmanager webhook writes the incident and Outbox record in one PostgreSQL transaction. BullMQ delivers the collection job. The worker gathers metrics, logs, and traces in one time window and preserves useful evidence even if a source fails.” |
| 0:27–0:43 | In **Guided incident replay**, select **Investigate**, open **Inspect RCA citations**, then expand **Evidence trace-1**. | “This mocked root-cause report links back to curated test evidence. The trace citation records an HTTP 500. Opening the citation lets me inspect the evidence behind the explanation.” |
| 0:43–1:02 | Return to the guide and select **Respond**. Run the request, approval, execution and recovery simulation. | “The private workflow requires an independent approver and a separate execution confirmation. Here, each button updates a browser-only replay.” |
| 1:02–1:15 | Select **Verify** and choose **Read the recorded audit**. End on the hosted URL. | “The isolated test measured recovery against post-action traffic. The audit records the approval and disposition. You can explore this case in the hosted dashboard using only the bundled demo data.” |

The [local acceptance report](acceptance/milestone-23-3.md) and [hosted verification](acceptance/milestone-23-4.md) support the technical claims. Final live Gemini evaluation remains deferred.
