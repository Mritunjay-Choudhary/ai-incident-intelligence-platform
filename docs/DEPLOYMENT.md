# Deployment and security

| Environment | Process and data |
| --- | --- |
| Vercel | Public Signal dashboard built from `apps/dashboard`. Visitors can filter fictional incidents, read alerts and timelines, and inspect curated evidence and recommendations. |
| Render | Separate HTTP process built from `Dockerfile.demo` using [render.yaml](../render.yaml). Its image contains the demonstration service and its PostgreSQL client. |
| Neon demonstration project | A separate project containing the independently authored `signal_demo` dataset and a dedicated SQL-created reader role. |
| Local Docker Compose | The complete private operational platform, including the dashboard proxy, ingestion, workers, Simulator, and observability. The operational database uses its existing independent configuration. |

## Public demonstration

1. After deployment is authorized, prepare a new Neon project and its empty `signal_demo` database. Follow the bootstrap and role instructions in [Demonstration database](../deployment/demo/README.md). Use the direct endpoint and retain the owner credential privately. Use the role's connection string with `sslmode=verify-full` for Render. [Neon TLS configuration](https://neon.com/docs/connect/connect-securely)
2. Configure Render from the repository's Blueprint. Provide the reader URL only as `DEMO_DATABASE_URL` and set `DEMO_ALLOWED_ORIGIN` to the exact HTTPS Vercel origin. The service checks its configuration, TLS, database identity, and effective database grants before it listens. The Blueprint disables automatic deployment. [Render Blueprint reference](https://render.com/docs/blueprint-spec)
3. Set the Vercel root directory to `apps/dashboard`, use Node 24.x, and set `VITE_DEMO_API_ORIGIN` to the exact HTTPS `*.onrender.com` service origin. The checked-in Vercel configuration builds `dist-demo`. The build rejects private builds in Vercel and emits a browser content policy with that single API origin. Use the matching configured Vercel origin when verifying hosted browser access. [Vercel Vite configuration](https://vercel.com/docs/frameworks/frontend/vite)

Render accepts credential-free `GET /health` and the following paths beneath `/api/v1/dashboard`: `/overview`, `/incidents`, `/incidents/:incidentId`, and the incident's `/alerts`, `/timeline`, and `/demo-evidence`. The dataset is public to HTTP clients. CORS restricts browser use to the configured origin. The process has bounded requests, SQL query time, concurrent work, connection pool size and response size. Common operational credential settings are rejected on startup. Keep the service environment limited to the demo database URL, browser origin, and platform settings.

The database bootstrap grants read access to six synthetic tables. Demo responses project named display fields from those tables. Never import operational snapshots, reports, execution history, credentials, or incident identifiers into this dataset. The service-specific image and the database grants independently constrain any mistake in route registration.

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
