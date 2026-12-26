# Portfolio materials

## Resume bullets

- Built a Node.js and TypeScript incident intelligence platform that turns Alertmanager notifications into persisted incidents and collects Prometheus metrics, Loki logs, and Jaeger traces in a shared evidence window.
- Implemented a transactional PostgreSQL Outbox and BullMQ delivery with deterministic job IDs, lease fencing, and bounded retries that preserve successful evidence during partial failures.
- Designed an audited simulator remediation workflow with independent approval, explicit execution confirmation, and receipt-based reconciliation for uncertain outcomes.
- Built a React portfolio demo that runs from static Vercel assets with a sanitized fixture, mock RCA, and browser-only replay. Verified it with the private stack stopped and network requests blocked.

Optional quantified bullet for an engineering-focused resume:

- Verified alert processing through two persisted recommendations in 22.862 seconds from Outbox creation in an isolated Compose smoke test using an offline RCA fixture. The same run confirmed that replayed jobs preserved the existing artifacts. [Verification](PROJECT_PROGRESS.md#milestone-2226--final-reliability-acceptance)

## 75-second project demo

Record the local portfolio build in a clean browser window. Keep the demo provenance labels visible. Use the fixture and browser replay throughout the recording.

| Time | On screen | Narration |
| --- | --- | --- |
| 0:00–0:12 | Open the showcase and pause on the checkout example. | “When checkout fails, responders have to piece together alerts, logs, and traces. Signal links that evidence to a single incident. This demo uses a reconstructed case from isolated tests.” |
| 0:12–0:27 | Open **Architecture**, select **Collect**, then select **Redis / BullMQ**. | “An authenticated Alertmanager webhook writes the incident and Outbox record in one PostgreSQL transaction. BullMQ delivers the collection job. The worker gathers metrics, logs, and traces in one time window and preserves useful evidence even if a source fails.” |
| 0:27–0:43 | In **Guided incident replay**, advance to **Investigate**, open the RCA citations, and expand the trace citation. | “This mocked root-cause report links back to evidence. Here the payment trace shows an HTTP 500. The evidence record lets me check what supports the explanation.” |
| 0:43–1:02 | Return to the guide and select **Respond**. Run the request, approval, execution and recovery simulation. | “The private workflow requires a separate approver and an explicit execution confirmation. These buttons replay the steps in the browser. They don't dispatch a real change.” |
| 1:02–1:15 | Select **Verify**, open the recorded audit, and end on the verification section. | “The isolated test recorded recovery after payment traffic resumed. Signal keeps the approval, action, and recovery observations in the audit history. The showcase and dashboard run entirely from static assets.” |

Use [the local demo instructions](../README.md#run-the-portfolio-demo) to record. The [acceptance report](acceptance/milestone-23-3.md) supports the technical claims. Final live Gemini evaluation remains deferred.
