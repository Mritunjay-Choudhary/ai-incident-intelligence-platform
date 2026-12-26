# Portfolio materials

## Resume bullets

- Built a Node.js incident intelligence platform and React/TypeScript dashboard that turn Alertmanager notifications into persisted incidents and correlate Prometheus metrics, Loki logs, and Jaeger traces in a shared evidence window.
- Implemented a transactional PostgreSQL Outbox and BullMQ delivery with deterministic job IDs, lease fencing, and bounded retries that preserve successful evidence during partial failures.
- Designed an audited simulator remediation workflow with independent approval, explicit execution confirmation, and receipt-based reconciliation for uncertain outcomes.
- Built and verified a public React portfolio on Vercel with a sanitized fixture, mocked RCA, and browser-only remediation replay. Tested hosted deep links and confirmed that dashboard search and replay work after disconnecting the browser.

Optional quantified bullet for an engineering-focused resume:

- Verified alert processing through two persisted recommendations in 22.862 seconds from Outbox creation in an isolated Compose smoke test using an offline RCA fixture. The same run confirmed that replayed jobs preserved the existing artifacts. [Verification](PROJECT_PROGRESS.md#milestone-2226--final-reliability-acceptance)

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
