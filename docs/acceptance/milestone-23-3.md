# Milestone 23.3 release acceptance

The portfolio release uses static assets from `apps/dashboard/dist-demo`. The review used loopback fixtures, a fresh native PostgreSQL instance, and the checked-in synthetic data. Hosting and operational data stayed outside the acceptance run.

## Results

| Gate | Result |
| --- | --- |
| Portfolio and standalone dashboard | PASS. Chrome verified the showcase, architecture controls, workflow, guided replay, deep links, search, filtering, pagination, charts and evidence with the private stack stopped. The request filter allowed only local static assets and page loads. |
| Layout, accessibility and load | PASS. Chrome covered 390, 768 and 1365 pixel viewports, keyboard navigation, both themes, and browser error checks. Axe reported zero violations across seven scanned view and theme states after the contrast fixes. The cold loopback landing heading was ready in about 1 second in the acceptance run, with 135 KiB of gzip JavaScript. Hosted performance remains unmeasured. |
| Public security | PASS. The static artifact allowlist and marker scan passed. Local responses used the configured Vercel headers. Browser CSP blocked a connection probe. The test server rejected mutation and API requests. The Vercel build guard rejected connected mode and an invalid repository URL without echoing it. |
| Fixtures and private regressions | PASS. Dashboard 56, ingestion 241 with zero skipped, simulator 3, and configuration and fixture scripts 7. The connected Chrome suite passed sign-in, read-only access, independent approval, guarded execution, uncertainty and reconciliation against its isolated fixture. |
| Build and supply chain | PASS. Both dashboard production builds, Prisma validation and client compilation, both Compose configuration checks, and `git diff --check` passed. All four npm lockfile audits reported zero advisories. Redacted Gitleaks scans found zero secrets in reachable history, source, and the demo assets. |
| Hosted acceptance | Pending. Run the protected-preview gate before production promotion. [Vercel release steps](../DEPLOYMENT.md#vercel-release-steps) |

## Defects corrected

- Increased light-mode contrast for primary actions, the selected workflow step, and resolved badges. Button colors now switch immediately with the theme to avoid low-contrast intermediate colors.
- Reconciled the latency alert name with the Prometheus rule. Metric citations now resolve to the stored fixture series. The latency case distinguishes omitted logs from a collector failure and the partial case identifies the historical retry checkpoint.
- Clarified that the checkout sequence is reconstructed from separate tests. Mocked analysis, recorded measurements and the temporary browser replay retain distinct labels.
- Corrected stale private runtime notes and updated the release procedure. The browser regression now loads declared SPA paths with the configured headers and checks the artifact boundary independently of Vite preview's fallback.

## PostgreSQL smoke

Ordinary runs skip the legacy hosted-demo integration test when `DEMO_TEST_DATABASE_PORT` is unset. Acceptance initialized PostgreSQL 17.12 in a temporary local data directory, bound it to a loopback-only ephemeral port, and loaded the checked-in fictional dataset plus a synthetic private-table marker. The reader could select the intended data and was denied private-table reads and writes. This check covers the retired API's SQL and HTTP boundaries. The Vercel demo has no database dependency. [Disposable verification recipe](../../deployment/demo/README.md#disposable-postgresql-verification)

## Outstanding checks

- Hosted Vercel routing, deployment protection, and CDN response headers await an authorized preview. Local checks used the declared rewrites and headers on loopback.
- Docker image builds, image CVE scans and a live private Compose smoke were outside this run. Compose configuration and isolated private security and reliability regressions are covered here. [Previous live isolation checks](milestone-22-3.md)
- Final live Gemini evaluation remains deferred. The public RCA is mocked. [Evaluation status](../PROJECT_PROGRESS.md#milestone-1884-live-gemini-evaluation)
