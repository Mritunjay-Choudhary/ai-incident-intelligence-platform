param([string]$Project = 'm221accept2')

$ErrorActionPreference = 'Stop'
if ($Project -notmatch '^m221accept[a-z0-9_-]*$') {
  throw 'Use a dedicated m221accept Compose project name'
}
$compose = Join-Path $PSScriptRoot 'compose.yml'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$base = @('compose', '-p', $Project, '-f', $compose)
$psql = @($base + @('exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', 'm221_pipeline', '-v', 'ON_ERROR_STOP=1'))

function Apply-LocalSql([string]$Path) {
  Get-Content -Raw -LiteralPath $Path | docker @psql -q
  if ($LASTEXITCODE -ne 0) { throw "Disposable database setup failed in $Path" }
}

docker @base up -d --no-build --wait postgres redis
if ($LASTEXITCODE -ne 0) { throw 'Disposable database and Redis failed to start' }
$db = docker @psql -Atc "SELECT current_database(), count(*) FROM pg_tables WHERE schemaname = 'public'"
if ($LASTEXITCODE -ne 0 -or $db -ne 'm221_pipeline|0') {
  throw 'Expected a fresh disposable m221_pipeline database'
}

foreach ($migration in (Get-ChildItem (Join-Path $repo 'apps/incident-ingestion/prisma/migrations') -Directory | Sort-Object Name)) {
  if ($migration.Name -like '*_add_incident_pipeline') {
    Apply-LocalSql (Join-Path $PSScriptRoot 'seed-history.sql')
  }
  Apply-LocalSql (Join-Path $migration.FullName 'migration.sql')
  Write-Output $migration.Name
}
Apply-LocalSql (Join-Path $PSScriptRoot 'atomic-audit-setup.sql')
