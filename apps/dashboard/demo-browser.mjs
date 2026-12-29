import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright-core'

const output = new URL('./dist-demo/', import.meta.url)
const files = (await readdir(output, { recursive: true })).map(file => file.replaceAll('\\', '/'))
const html = (await readFile(new URL('index.html', output), 'utf8')).replaceAll('&#39;', "'")
assert.match(html, /connect-src 'none'/)
assert.match(html, /form-action 'none'/)
const assetTypes = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2' }
const artifacts = new Map()
for (const file of files.filter(file => file !== 'assets')) {
  assert.match(file, /^(?:index\.html|signal\.svg|assets\/[\w.-]+\.(?:js|css|woff2))$/, 'Unexpected public artifact')
  const contents = await readFile(new URL(file, output))
  if (!file.endsWith('.woff2')) {
    const privateMarker = /\/api\/v1\/dashboard|X-Dashboard-CSRF|session-ended|DASHBOARD_NOT_CONFIGURED|VITE_DEMO_API_ORIGIN|onrender\.com|demo-build-sentinel\.invalid|fixture-secret-should-never-be-bundled|(?:postgres(?:ql)?|redis):\/\/|generativelanguage\.googleapis\.com|api\.openai\.com|DEMO_DATABASE_URL|PAYMENT_FAULT_ADMIN_TOKEN|DASHBOARD_TOKEN|https?:\/\/(?:127\.0\.0\.1|localhost|incident-ingestion|redis)(?=[:/"'])/i
    assert.ok(!privateMarker.test(contents.toString('utf8')), `Private marker in public artifact ${file}`)
  }
  artifacts.set('/' + file, contents)
}

const config = JSON.parse(await readFile(new URL('./vercel.json', import.meta.url), 'utf8'))
assert.equal(config.buildCommand, 'npm run build:demo')
assert.equal(config.outputDirectory, 'dist-demo')
assert.deepEqual(config.rewrites.map(({ source }) => source).sort(), [
  '/audit', '/dashboard', '/executions', '/incidents', '/incidents/:path*', '/memory', '/plans',
])
assert.ok(config.rewrites.every(rewrite => rewrite.destination === '/index.html'))
assert.equal(config.headers.length, 1)
assert.equal(config.headers[0].source, '/(.*)')
const headers = Object.fromEntries(config.headers[0].headers.map(({ key, value }) => [key, value]))
for (const directive of ["default-src 'none'", "script-src 'self'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'none'"]) {
  assert.ok(headers['Content-Security-Policy'].split('; ').includes(directive))
}
assert.equal(headers['X-Frame-Options'], 'DENY')
assert.equal(headers['X-Content-Type-Options'], 'nosniff')
assert.equal(headers['Referrer-Policy'], 'no-referrer')
assert.equal(headers['Strict-Transport-Security'], 'max-age=31536000')
assert.equal(headers['Permissions-Policy'], 'camera=(), geolocation=(), microphone=()')

// Serve only the release artifacts and the declared SPA routes. Vite preview's
// catch-all fallback would otherwise mask a missing Vercel rewrite.
const server = createServer((request, response) => {
  if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return }
  const { pathname } = new URL(request.url, 'http://127.0.0.1')
  const route = config.rewrites.find(({ source }) => source.endsWith('/:path*')
    ? pathname.startsWith(source.slice(0, -6)) : pathname === source || pathname === source + '/')
  const asset = route?.destination ?? (pathname === '/' ? '/index.html' : pathname)
  const bytes = artifacts.get(asset)
  if (!bytes) { response.writeHead(404).end(); return }
  response.writeHead(200, { ...headers, 'Content-Type': assetTypes[asset.split('.').at(-1)], 'Content-Length': bytes.length })
  response.end(request.method === 'GET' ? bytes : undefined)
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
let browser
try {
  for (const path of ['/api/v1/dashboard/session', '/executions/private-id', '/unmatched', '/assets/missing.js']) {
    assert.equal((await fetch(origin + path)).status, 404)
  }
  assert.equal((await fetch(origin + '/api/v1/dashboard/login', { method: 'POST' })).status, 405)
  browser = await chromium.launch({ channel: process.env.DASHBOARD_BROWSER || 'chrome' })
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  const requests = []
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    const type = request.resourceType()
    // Chromium reports the static favicon as "other".
    const staticIcon = url.pathname === '/signal.svg' && type === 'other'
    if (url.origin !== origin || url.pathname.startsWith('/api/') || request.method() !== 'GET' ||
        (!staticIcon && !['document', 'script', 'stylesheet', 'font', 'image'].includes(type))) {
      requests.push([url.pathname, type])
      return route.abort()
    }
    return route.continue()
  })
  const page = await context.newPage()
  const axe = process.env.DEMO_AXE_PATH ? await readFile(process.env.DEMO_AXE_PATH, 'utf8') : null
  const accessibilityChecks = []
  async function checkLayout(label) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Horizontal overflow on ${label}`)
    if (!axe) return
    const violations = await page.evaluate(async source => {
      if (!globalThis.axe) (0, eval)(source)
      const result = await globalThis.axe.run({ runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } })
      return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => ({
        selector: node.target.join(' '), checks: node.any.map(check => check.message),
      })) }))
    }, axe)
    accessibilityChecks.push({ label, violations })
  }
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  const consoleErrors = []
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push([message.location().url, message.text()]) })
  const landing = await page.goto(origin)
  await page.getByRole('heading', { level: 1, name: /From alert to verified recovery/ }).waitFor()
  assert.equal(landing.status(), 200)
  for (const [key, value] of Object.entries(headers)) assert.equal(await landing.headerValue(key), value)
  const landingTiming = await page.evaluate(() => ({
    ready: Math.round(performance.now()),
    js: performance.getEntriesByType('resource').map(item => new URL(item.name).pathname).filter(path => path.endsWith('.js')),
  }))
  const jsBytes = landingTiming.js.reduce((total, path) => total + gzipSync(artifacts.get(path)).length, 0)
  console.log(`Cold loopback landing heading ${landingTiming.ready} ms, ${Math.round(jsBytes / 1024)} KiB gzip JS.`)
  const github = page.getByRole('link', { name: 'GitHub' })
  const repository = process.env.DEMO_GITHUB_REPOSITORY_URL?.replace(/\/$/, '')
  if (repository) assert.equal(await github.getAttribute('href'), repository)
  else assert.equal(await github.count(), 0)
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Skip to project content')
  await checkLayout('mobile showcase, light')
  await page.getByRole('button', { name: 'Switch to dark mode' }).click()
  assert.ok(await page.locator('html').evaluate(element => element.classList.contains('dark')))

  const architecture = page.getByRole('region', { name: 'System architecture' })
  await page.getByRole('link', { name: 'Architecture', exact: true }).click()
  await architecture.getByRole('button', { name: 'Collect', exact: true }).press('Enter')
  await architecture.getByRole('button', { name: 'Redis / BullMQ' }).first().click()
  await architecture.getByText('Job delivery', { exact: true }).waitFor()
  await page.setViewportSize({ width: 768, height: 1024 })
  await checkLayout('tablet architecture, dark')
  await architecture.getByRole('button', { name: 'Memory', exact: true }).click()
  await architecture.getByRole('button', { name: 'Incident memory' }).first().click()
  await architecture.getByText(/Fingerprints, full-text scores/).waitFor()
  await architecture.getByRole('button', { name: 'Respond', exact: true }).click()
  await architecture.getByRole('button', { name: 'Gemini / RCA provider' }).click()
  await architecture.getByText('Optional external service', { exact: true }).waitFor()

  await page.setViewportSize({ width: 1365, height: 900 })
  const workflow = page.getByRole('region', { name: 'Backend workflow' })
  const stages = ['Alert detection', 'Ingestion', 'Outbox', 'BullMQ', 'Evidence collection', 'Analysis', 'RCA', 'Recommendation', 'Approval', 'Execution', 'Recovery']
  for (const [index, stage] of stages.entries()) {
    await workflow.getByText(`Step ${index + 1} of 11`, { exact: true }).waitFor()
    await workflow.getByRole('heading', { name: stage, exact: true }).waitFor()
    assert.equal(await workflow.getByRole('button', { name: stage, exact: true }).getAttribute('aria-current'), 'step')
    if (index < stages.length - 1) await workflow.getByRole('button', { name: 'Next step' }).click()
  }
  assert.ok(await workflow.getByRole('button', { name: 'Next step' }).isDisabled())
  await workflow.getByRole('button', { name: 'Approval', exact: true }).click()
  await workflow.getByText('Step 9 of 11', { exact: true }).waitFor()

  const comparison = page.getByRole('region', { name: 'Incident memory replay' })
  for (const [name, outcome] of [['Recurrence', 'Validated reuse'], ['Similar symptoms', 'RAG-assisted RCA'], ['Novel incident', 'Fresh RCA']]) {
    await comparison.getByRole('button', { name }).click()
    await comparison.getByRole('heading', { name: outcome }).waitFor()
  }
  const guide = page.getByRole('region', { name: 'Guided incident replay' })
  await guide.getByText('HighPaymentServiceErrorRate', { exact: true }).waitFor()
  await guide.getByRole('button', { name: 'Next step' }).click()
  await guide.getByText('Mocked RCA', { exact: true }).waitFor()
  await guide.getByRole('button', { name: 'Next step' }).click()
  await guide.getByText('Browser-only simulation', { exact: true }).waitFor()
  for (const action of ['request', 'approval', 'execution', 'recovery check']) {
    await guide.getByRole('button', { name: 'Simulate ' + action }).click()
  }
  await guide.getByText('Replay complete').waitFor()
  await guide.getByRole('button', { name: 'Next step' }).click()
  await guide.getByText(/Recorded payment errors fell from 1\.527 HTTP 5xx\/s to 0\/s/).waitFor()
  await guide.getByRole('link', { name: 'Read the recorded audit' }).click()
  await page.getByText('approved', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.scrollY), 0)
  await page.getByRole('link', { name: 'Project', exact: true }).click()
  await page.getByRole('heading', { name: 'Outstanding limitations' }).waitFor()
  await page.getByText('Implementation details', { exact: false }).first().click()
  await page.getByText(/An Outbox row is written/).waitFor()
  await checkLayout('desktop showcase, dark')
  await page.getByRole('link', { name: 'Open dashboard' }).first().click()
  assert.ok(await page.locator('html').evaluate(element => element.classList.contains('dark')))
  await page.getByRole('heading', { name: 'Recent incidents' }).waitFor()
  await page.reload()
  await page.getByRole('heading', { name: 'Recent incidents' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.recharts-surface').first().waitFor()
  await checkLayout('mobile dashboard chart, dark')
  await page.goto(origin + '/memory')
  await page.getByText('3 records', { exact: true }).waitFor()
  await checkLayout('mobile memory library, dark')
  await page.getByLabel('Search knowledge records').fill('5xx')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByText(/2 records matching/).waitFor()
  await page.getByRole('link', { name: 'Exact reuse' }).click()
  await page.reload()
  await page.getByText(/Verified reuse ·/).waitFor()
  await page.getByText(/Excluded · invalidated/).waitFor()
  await checkLayout('mobile reuse, dark')
  await page.goto(origin + '/dashboard')
  await page.getByRole('link', { name: 'Payment latency and recovery' }).click()
  await page.getByRole('heading', { name: 'Prometheus metrics' }).waitFor()
  await page.getByText('Sample values').click()
  await page.getByRole('cell', { name: '2425', exact: true }).waitFor()
  await page.getByRole('cell', { name: '4.75', exact: true }).waitFor()

  const errorIncident = '/incidents/23010000-0000-4000-8000-000000000001'
  await page.goto(origin + '/incidents')
  await page.getByRole('button', { name: 'Next page' }).click()
  await page.getByRole('link', { name: 'Early payment error exercise (illustrative)' }).waitFor()
  await page.getByLabel('Search', { exact: true }).fill('checkout')
  await page.locator('select[name="status"]').selectOption('RESOLVED')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByRole('link', { name: 'Checkout HTTP 500 errors' }).waitFor()
  assert.equal(await page.getByRole('link', { name: 'Partial evidence during checkout errors' }).count(), 0)
  await page.getByRole('button', { name: 'Switch to light mode' }).click()
  await page.locator('html:not(.dark)').waitFor()
  await checkLayout('mobile incident explorer, light')
  await page.getByRole('button', { name: 'Open navigation' }).press('Enter')
  await page.getByRole('dialog', { name: 'Navigation' }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: 'Navigation' }).waitFor({ state: 'hidden' })
  assert.ok(await page.getByRole('button', { name: 'Open navigation' }).evaluate(element => element === document.activeElement))

  for (const [tab, heading] of [['overview', 'Incident details'], ['alerts', 'Linked alerts'], ['logs', 'Loki logs'],
    ['traces', 'Jaeger traces'], ['timeline', 'Incident timeline']]) {
    const response = await page.goto(origin + errorIncident + '/' + tab)
    assert.equal(response.status(), 200)
    await page.getByRole('heading', { name: heading, exact: true }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), tab)
  }
  await page.goto(origin + '/plans')
  await page.getByText('PROPOSE_DISABLE_SIMULATED_ERROR', { exact: true }).first().waitFor()
  assert.equal(await page.getByRole('button', { name: /Request execution|Confirm execution|Sign in|Approve/ }).count(), 0)
  await page.goto(origin + '/incidents/23010000-0000-4000-8000-000000000003/analysis')
  await page.getByText('Partial evidence', { exact: true }).waitFor()
  await page.getByText('Retrying', { exact: true }).waitFor()
  await page.goto(origin + errorIncident + '/analysis')
  await page.getByText('Mocked RCA', { exact: true }).waitFor()
  await page.getByText('Evidence trace-1').click()
  await page.getByText(/A payment trace recorded HTTP 500/).waitFor()
  await page.setViewportSize({ width: 768, height: 1024 })
  await checkLayout('tablet RCA and expanded citation, light')

  await page.goto(origin + '/executions')
  for (const action of ['request', 'approval', 'execution', 'recovery check']) {
    await page.getByRole('button', { name: 'Simulate ' + action }).click()
  }
  await page.getByText('Replay complete').waitFor()
  await page.getByRole('link', { name: 'View execution audit' }).first().click()
  await page.getByText('approved', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('approved', { exact: true }).waitFor()
  await checkLayout('tablet audit history, light')

  assert.deepEqual(requests, [])
  assert.deepEqual(consoleErrors, [])
  const failedAccessibility = accessibilityChecks.filter(({ violations }) => violations.length)
  assert.deepEqual(failedAccessibility, [])
  if (axe) console.log(`Axe passed ${accessibilityChecks.length} viewport and theme checks.`)

  // Even an explicit connection attempt is stopped by the demo HTML policy.
  const directive = await page.evaluate(() => new Promise(resolve => {
    document.addEventListener('securitypolicyviolation', event => resolve(event.violatedDirective), { once: true })
    void fetch('/demo-connect-check').catch(() => {})
    setTimeout(() => resolve('timeout'), 1000)
  }))
  assert.equal(directive, 'connect-src')
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
  console.log('Showcase interactions, standalone dashboard, and public artifact checks passed.')
} finally {
  await browser?.close()
  const closed = once(server, 'close')
  server.close()
  await closed
}
