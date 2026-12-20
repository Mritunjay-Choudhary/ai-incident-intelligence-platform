import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { configureDashboard } from './configure-dashboard.mjs'
import { provision } from './dashboard-users.mjs'
import { authenticate, parseAccounts } from '../apps/incident-ingestion/src/dashboard/accounts.js'
import { randomUUID } from 'node:crypto'

const fixtureToken = 't'.repeat(40)
function fixture(initial, local = fixtureToken) {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-config-'))
  const path = join(root, '.env')
  mkdirSync(join(root, 'apps/dashboard'), { recursive: true })
  writeFileSync(join(root, 'apps/dashboard/.env'), 'DASHBOARD_TOKEN=' + local + '\nDASHBOARD_API_PORT=4000\n')
  if (initial !== undefined) writeFileSync(path, initial)
  return { root, run: () => configureDashboard(root), read: () => readFileSync(path, 'utf8') }
}

test('use only the dashboard token for root Compose interpolation and preserve unrelated settings', () => {
  for (const initial of ['OTHER=keep', 'OTHER=keep\r\nDASHBOARD_TOKEN=\r\n']) {
    const { run, read } = fixture(initial)
    run()
    const updated = read()
    assert.deepEqual(parseEnv(updated), { OTHER: 'keep', DASHBOARD_TOKEN: fixtureToken })
    run()
    assert.equal(read(), updated)
  }
})

test('never replace a valid root setting and reject ambiguous or invalid settings', () => {
  const initial = 'DASHBOARD_TOKEN=' + 'x'.repeat(40)
  const configured = fixture(initial)
  configured.run()
  assert.equal(configured.read(), initial)
  for (const input of ['DASHBOARD_TOKEN=bad', initial + '\nDASHBOARD_TOKEN=']) {
    const { run, read } = fixture(input)
    assert.throws(run, /root DASHBOARD_TOKEN/)
    assert.equal(read(), input)
  }
  assert.throws(fixture('', 'invalid').run, /Invalid dashboard token/)
})

test('generate a format-compliant token only on explicit setup when both sources are empty', () => {
  const { run, read } = fixture(undefined, '')
  run()
  const value = parseEnv(read()).DASHBOARD_TOKEN
  assert.match(value, /^[\w-]{43}$/)
  run()
  assert.equal(parseEnv(read()).DASHBOARD_TOKEN, value)
})

test('provision salted accounts without storing passwords or replacing an existing file', async () => {
  const { root } = fixture('')
  const path = join(root, '.env.dashboard-users')
  const password = randomUUID()
  await assert.rejects(provision(path, ['account:admin'], async () => password))
  await assert.rejects(provision(path, ['account:operator'], async () => randomUUID()))
  await provision(path, ['account:viewer', 'owner:approver'], async () => password)
  const raw = readFileSync(path, 'utf8')
  assert.ok(!raw.includes(password))
  const users = parseAccounts(parseEnv(raw).DASHBOARD_USERS)
  assert.notEqual(users.get('account').salt, users.get('owner').salt)
  assert.deepEqual(await authenticate(users, 'owner', password), { username: 'owner', role: 'approver' })
  await assert.rejects(provision(path, ['new:viewer'], async () => password), { code: 'EEXIST' })
  assert.equal(readFileSync(path, 'utf8'), raw)
})

test('Compose gives both services the same token without sharing ingestion settings', async t => {
  const { root, run } = fixture('')
  copyFileSync(new URL('../docker-compose.yml', import.meta.url), join(root, 'docker-compose.yml'))
  for (const app of ['incident-ingestion', 'simulator/payment-service']) {
    mkdirSync(join(root, 'apps', app), { recursive: true })
    writeFileSync(join(root, 'apps', app, '.env'), 'DATABASE_URL=unused\n')
  }
  function resolveServices() {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^(DASHBOARD_|REMEDIATION_|COMPOSE_)/i.test(name)))
    const result = spawnSync('docker', ['compose', '--profile', 'dashboard', 'config', '--format', 'json'],
      { cwd: root, env, encoding: 'utf8', windowsHide: true })
    if (['ENOENT', 'EPERM'].includes(result.error?.code)) return null
    assert.equal(result.status, 0, 'docker compose config failed')
    return JSON.parse(result.stdout).services
  }
  const before = resolveServices()
  if (!before) return t.skip('Requires the Docker Compose CLI')
  assert.equal(before.dashboard.environment.DASHBOARD_TOKEN, '')
  assert.equal(before['incident-ingestion'].environment.DASHBOARD_MUTATIONS_ENABLED, 'false')
  assert.equal(before['incident-ingestion'].environment.REMEDIATION_EXECUTION_ENABLED, 'false')
  const password = randomUUID()
  await provision(join(root, '.env.dashboard-users'), ['owner:approver'], async () => password)
  writeFileSync(join(root, '.env.auto-rca'), 'AUTO_RCA_ENABLED=true\nGEMINI_API_KEY=fixture-provider-key\n')
  run()
  const services = resolveServices()
  assert.equal(services.dashboard.environment.DASHBOARD_TOKEN, fixtureToken)
  assert.equal(services['incident-ingestion'].environment.DASHBOARD_TOKEN, fixtureToken)
  assert.equal(services.dashboard.environment.DATABASE_URL, undefined)
  assert.equal(services['incident-context-worker'].environment.DASHBOARD_TOKEN, undefined)
  assert.ok(parseAccounts(services['incident-ingestion'].environment.DASHBOARD_USERS).has('owner'))
  for (const name of ['dashboard', 'incident-context-worker']) {
    assert.equal(services[name].environment.DASHBOARD_USERS, undefined)
    assert.equal(services[name].environment.PAYMENT_REMEDIATION_TOKEN, undefined)
  }
  assert.equal(services['incident-context-worker'].environment.GEMINI_API_KEY, 'fixture-provider-key')
  assert.equal(services['incident-context-worker'].environment.AUTO_RCA_ENABLED, 'true')
  for (const name of ['dashboard', 'incident-ingestion', 'payment-service']) {
    assert.equal(services[name].environment.GEMINI_API_KEY, undefined)
    assert.equal(services[name].environment.AUTO_RCA_ENABLED, undefined)
  }
})
