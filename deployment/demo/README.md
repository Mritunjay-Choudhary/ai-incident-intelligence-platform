# Demonstration database

This legacy database fixture documents the Milestone 22.3 demo API. The current public demo uses a [static Vercel build](../../docs/DEPLOYMENT.md).

Use a separate Neon project with an empty database named `signal_demo`. Run [bootstrap.sql](bootstrap.sql) in that database as its owner with `psql -v ON_ERROR_STOP=1 -f deployment/demo/bootstrap.sql`. Keep the owner connection available only for setup. The bootstrap creates fictional portfolio examples and a restricted reader with login disabled.

From the owner’s `psql` session, use `\password signal_demo_reader` with a generated password, then run `ALTER ROLE signal_demo_reader LOGIN;`. Use the direct Neon endpoint for `DEMO_DATABASE_URL` with database `signal_demo` and username `signal_demo_reader`. The API verifies TLS server identity and checks the role and dataset before listening. Use SQL to create the role so it receives the scoped grants in the bootstrap. [Neon role privileges](https://neon.com/docs/reference/compatibility#roles-and-permissions)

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

Run the bootstrap after `pg_isready` reports the server is accepting connections. The tests use the same HTTP boundary and SQL projections with the local reader role. Production configuration is tested separately because it requires a verified Neon TLS connection.
