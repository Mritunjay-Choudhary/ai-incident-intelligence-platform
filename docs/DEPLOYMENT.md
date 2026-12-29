# Deployment and security

| Environment | Process and data |
| --- | --- |
| Vercel portfolio demo | Static project showcase and Signal dashboard with a bundled, deterministic dataset. Visitors can explore the architecture, replay a checkout incident and inspect evidence and audit records. |
| Private Docker Compose | Connected dashboard, authenticated proxy, ingestion, workers, simulator and observability. The operational database uses its existing configuration. |

## Public demonstration

The Vercel build uses the browser-only dashboard mode. It needs Node 24.x, a project root of `apps/dashboard`, and the checked-in [Vercel configuration](../apps/dashboard/vercel.json). The configuration runs `npm run build:demo`, publishes `dist-demo`, and rewrites dashboard deep links to the static entry page. The showcase runs without server functions, an external API or a database. The previous Render blueprint is retired. The legacy standalone demo API and its database bootstrap are retained as historical implementation and regression fixtures. [Vercel Vite setup](https://vercel.com/docs/frameworks/frontend/vite)

Verify locally from `apps/dashboard` before authorizing any deployment.

```powershell
npm ci
npm run build:demo
npm run preview:demo
```

Open the loopback URL printed by preview. The public root opens the project showcase. It includes an interactive architecture diagram, an eleven-step backend workflow, a guided HTTP error case, reliability explanations, and documented verification and limitations. Open Dashboard leads to `/dashboard`, which retains the incident overview and evidence navigation. The connected dashboard keeps its overview at `/`.

To show the GitHub link, set `DEMO_GITHUB_REPOSITORY_URL` in the shell before building locally, or configure it as a build environment variable in Vercel. Supply the public HTTPS GitHub repository URL with only the owner and repository path. The build rejects credentials, query strings, fragments and other URLs. When the setting is blank, the link is omitted. The URL is embedded in the static build as a user-initiated navigation link.

The guided replay and dashboard execution page use the same browser-only request, approval, execution and recovery interaction. Replay progress is temporary and recorded audit data stays intact.

### Vercel release steps

After deployment is authorized, configure a Vercel project for the reviewed repository revision. Set the root directory to `apps/dashboard`, framework to **Vite**, and Node.js to **24.x**. Use `npm ci` as the install command. The checked-in configuration sets the build command to `npm run build:demo` and the output directory to `dist-demo`. Set `DEMO_GITHUB_REPOSITORY_URL` only if a confirmed public repository link should appear. The project requires no private environment values. Git integration can deploy on push or import, so link the repository only after authorization. [Vercel project builds](https://vercel.com/docs/builds/configure-a-build) · [Vercel Git deployments](https://vercel.com/docs/git)

Enable Vercel Authentication for Preview. From the repository root of a clean checkout of the reviewed revision with no local secret files, run `vercel link` and select the configured project, then run `vercel deploy` to create a preview. Open its protected URL, load `/`, then hard-refresh `/dashboard`, `/incidents`, an incident’s `/analysis` tab, `/plans`, `/executions`, and `/audit`. Check the HTTPS response headers, confirm the browser accepts the bundled assets and blocks connections, and verify `/api/v1/dashboard/session` returns 404. Confirm the deployment lists zero Functions. [Vercel SPA rewrites](https://vercel.com/docs/frameworks/frontend/vite#using-vite-to-make-spas) · [Vercel CLI preview workflow](https://vercel.com/docs/projects/deploy-from-cli)

After preview acceptance and production authorization, run `vercel promote <preview-url>` and wait for the resulting production deployment with `vercel inspect <production-deployment-url> --wait`. Preview promotion builds a new production deployment, so keep the public build settings and optional GitHub URL consistent across environments. Repeat the route and header checks on the production URL. [Vercel promotion](https://vercel.com/docs/cli/promote)

### Data provenance

The [bundled dataset](../apps/dashboard/src/demo/data.ts) uses an explicit set of display fields and public-safe identifiers. The HTTP 500 case draws on the isolated error acceptance runs. The latency case uses the recorded test span and recovery measurements. The partial case represents a collector retry that retained metrics and traces. The recorded response sequence and outcome come from isolated simulator exercises with test accounts. [Mock pipeline acceptance](acceptance/milestone-22-1-1.md) · [Remediation acceptance](PROJECT_PROGRESS.md#milestone-20632066-live-remediation-verification) · [Collection acceptance](PROJECT_PROGRESS.md#milestone-16-live-verification)

The demo assembles representative scenarios from separate isolated tests. It uses reconstructed timestamps and series, plus illustrative rows for browsing and pagination. The RCA and citation text is curated mock output. The interactive replay generates temporary browser state and leaves the bundled audit records intact. Fixture updates should project selected facts from reviewed synthetic test reports only. Exclude raw exports, real incident and account identifiers, private telemetry, connection details, secrets and tokens.

### Public build boundary

The demo uses a local read adapter and ships static assets only. The connected HTTP transport, session and remediation controls are excluded from the public bundle. The build exposes only the optional validated repository link from the environment. Vercel routes dashboard deep links to the static entry page and the configuration defines zero API rewrites. The HTML and Vercel content policies block browser connections and form submission. [Browser connection policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src)

Run `npm test` for both dashboard modes. After building each output, `npm run test:browser` exercises the connected dashboard against a disposable local test fixture, and `npm run test:browser:demo` exercises showcase navigation, the guided replays, the offline dashboard and the public bundle boundary. The demo browser suite serves only the built assets and declared Vercel SPA routes with the configured headers on loopback. Set `DEMO_AXE_PATH` to a trusted local `axe.min.js` to include accessibility checks. For the configured-link check, use the same `DEMO_GITHUB_REPOSITORY_URL` value in the test shell as at build time.

Include `/memory` and `/incidents/23010000-0000-4000-8000-000000000004/memory` in deep-link checks. Search for `5xx`, open the simulated exact reuse and follow its historical source. These paths use the static entry page. Keep `/api/v1/dashboard/memory` outside the public rewrites.

## Full local operation

Set the private database and simulator settings from their environment examples. Supply a dedicated random `PAYMENT_FAULT_ADMIN_TOKEN` in the simulator's ignored `.env` to exercise production-image fault controls. For manual fault requests include the Bearer credential. Simulator remediation uses a different, narrower token.

```powershell
node scripts/configure-local-security.mjs
node scripts/configure-dashboard.mjs
docker compose --profile dashboard config --quiet
docker compose --profile dashboard up -d --build
```

The setup script fills missing root `.env` values for Alertmanager and Grafana. Compose mounts the webhook bearer as a secret in Alertmanager and ingestion. Grafana reads its initial administrator password from a separate secret. Existing Grafana databases retain their stored password and require rotation through Grafana when one was previously configured. The Docker host's published ports are loopback-only. Redis is reachable only on the worker's internal queue network. Alloy receives application syslog over loopback UDP. This preserves Loki's service labels and Docker's local log cache. Syslog buffering is bounded and telemetry may be lost under pressure. [Docker syslog driver](https://docs.docker.com/engine/logging/drivers/syslog/)

The private dashboard provides visibility across a single trusted workspace. For signed-in reads, configure the existing accounts and set `DASHBOARD_ALLOW_ANONYMOUS_READS=false`. The loopback Compose profile retains its development read-only default. An authenticated production webhook accepts at most 25 alerts and 100 KiB per request. The standalone development webhook accepts loopback requests without a configured secret. See [private dashboard setup](LOCAL_OPERATIONS.md#read-only-incident-dashboard) and [architecture](ARCHITECTURE.md).
