# Demonstration database

This legacy database fixture covers the Milestone 22.3 demo API. The current public demo uses a [static Vercel build](../../docs/DEPLOYMENT.md). Use the disposable check below for regression verification.

The retired hosted design used a separate `signal_demo` database. The bootstrap creates fictional examples and a restricted reader with login disabled. The legacy API checks PostgreSQL TLS, the reader role, and the dataset when it starts in production mode.

## Disposable PostgreSQL verification

From the repository root, these commands use a fresh PostgreSQL 17 container with temporary storage, loopback-only access and disposable test passwords. The private marker exists solely to check denial of access.

```powershell
docker run --rm -d --name signal-demo-db-test --tmpfs /var/lib/postgresql/data `
  -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=local-demo-admin-placeholder `
  -e POSTGRES_DB=signal_demo postgres:17-alpine
docker exec signal-demo-db-test pg_isready -h 127.0.0.1 -U postgres -d signal_demo
Get-Content -Raw deployment/demo/bootstrap.sql | docker exec -i signal-demo-db-test psql -U postgres -d signal_demo -v ON_ERROR_STOP=1
@'
ALTER ROLE signal_demo_reader PASSWORD 'local-demo-reader-placeholder' LOGIN;
CREATE TABLE public.private_incident_example (id uuid, secret text);
INSERT INTO public.private_incident_example VALUES ('10000000-0000-4000-8000-000000000004', 'private-sentinel');
'@ | docker exec -i signal-demo-db-test psql -U postgres -d signal_demo -v ON_ERROR_STOP=1
$binding = docker port signal-demo-db-test 5432
if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Expected a loopback database port' }
$env:DEMO_TEST_DATABASE_PORT = $Matches[1]
node --test apps/incident-ingestion/test/demoDatabase.test.js apps/incident-ingestion/test/demoSecurity.test.js
Remove-Item Env:DEMO_TEST_DATABASE_PORT
docker stop signal-demo-db-test
```

Run the bootstrap after `pg_isready` reports the server is accepting connections. Without `DEMO_TEST_DATABASE_PORT`, the smoke test skips so normal test runs need no native server. Set the port only for the loopback disposable fixture. The local check exercises the legacy HTTP boundary, SQL projections and permissions. Hosted PostgreSQL TLS is outside its scope.
