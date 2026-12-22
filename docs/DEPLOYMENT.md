# Deployment and security

| Environment | Process and data |
| --- | --- |
| Vercel portfolio demo | Static Signal dashboard with a bundled, deterministic dataset. Visitors can search and filter incidents, inspect evidence and browse test response history. |
| Private Docker Compose | Connected dashboard, authenticated proxy, ingestion, workers, simulator and observability. The operational database uses its existing configuration. |

## Public demonstration

The Vercel build uses the browser-only dashboard mode. It needs Node 24.x, a project root of `apps/dashboard`, and the checked-in [Vercel configuration](../apps/dashboard/vercel.json). The configuration runs `npm run build:demo`, publishes `dist-demo`, and rewrites dashboard deep links to the static entry page. No environment variables, server functions, external API, or database are required. The previous Render blueprint is retired. The legacy standalone demo API and its database bootstrap are retained as historical implementation and regression fixtures. [Vercel Vite setup](https://vercel.com/docs/frameworks/frontend/vite)

Verify locally from `apps/dashboard` before authorizing any deployment.

```powershell
npm ci
npm run build:demo
npm run preview:demo
```

Open the loopback URL printed by preview. The overview links to the HTTP error, latency, and partial evidence cases. Metrics, logs, traces, pipeline stages, RCA citations, recommendations, execution records and audit entries are available from the shared dashboard views. The execution page also has a resettable browser-only replay for request, approval, execution and recovery. Reloading clears replay progress.

### Data provenance

The [bundled dataset](../apps/dashboard/src/demo/data.ts) uses an explicit set of display fields and public-safe identifiers. The HTTP 500 case draws on the isolated error acceptance runs. The latency case uses the recorded test span and recovery measurements. The partial case represents a collector retry that retained metrics and traces. The recorded response sequence and outcome come from isolated simulator exercises with test accounts. [Mock pipeline acceptance](acceptance/milestone-22-1-1.md) · [Remediation acceptance](PROJECT_PROGRESS.md#milestone-20632066-live-remediation-verification) · [Collection acceptance](PROJECT_PROGRESS.md#milestone-16-live-verification)

The demo uses fixed timestamps, reconstructed series and example rows for browsing and pagination. The RCA and citation text is curated mock output. The interactive replay generates temporary browser state and leaves the bundled audit records intact. Fixture updates should project selected facts from reviewed synthetic test reports only. Exclude raw exports, real incident and account identifiers, private telemetry, connection details, secrets and tokens.

### Public build boundary

The demo uses a local read adapter and ships static assets only. The connected HTTP transport, session and remediation controls are excluded from the public bundle. The build excludes environment-variable injection and Vercel has no API rewrites. The HTML and Vercel content policies block browser connections and form submission. [Browser connection policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src)

Run `npm test` for both dashboard modes. After building each output, `npm run test:browser` exercises the connected dashboard against a disposable local test fixture, and `npm run test:browser:demo` exercises the offline production demo and public bundle boundary.

## Full local operation

Set the private database and simulator settings from their environment examples. Supply a dedicated random `PAYMENT_FAULT_ADMIN_TOKEN` in the simulator's ignored `.env` to exercise production-image fault controls. For manual fault requests include the Bearer credential. Simulator remediation uses a different, narrower token.

```powershell
node scripts/configure-local-security.mjs
node scripts/configure-dashboard.mjs
docker compose --profile dashboard config --quiet
docker compose --profile dashboard up -d --build
```

The setup script fills missing root `.env` values for Alertmanager and Grafana. Compose mounts the webhook bearer as a secret in Alertmanager and ingestion. Grafana reads its initial administrator password from a separate secret. Existing Grafana databases retain their stored password and require rotation through Grafana when one was previously configured. The Docker host's published ports are loopback-only. Redis is reachable only on the worker's internal queue network. Alloy receives application syslog over loopback UDP. This preserves Loki's service labels and Docker's local log cache. Syslog buffering is bounded and telemetry may be lost under pressure. [Docker syslog driver](https://docs.docker.com/engine/logging/drivers/syslog/)

The private dashboard provides visibility across a single trusted workspace. For signed-in reads, configure the existing accounts and set `DASHBOARD_ALLOW_ANONYMOUS_READS=false`. The loopback Compose profile retains its development read-only default. An authenticated production webhook accepts at most 25 alerts and 100 KiB per request. The standalone development webhook accepts loopback requests without a configured secret. See [private dashboard setup](../README.md#read-only-incident-dashboard) and [architecture](ARCHITECTURE.md).
