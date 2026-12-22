import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const files = await readdir(new URL('./dist-demo/', import.meta.url), { recursive: true })
const html = (await readFile(new URL('./dist-demo/index.html', import.meta.url), 'utf8')).replaceAll('&#39;', "'")
assert.match(html, /connect-src 'none'/)
assert.match(html, /form-action 'none'/)
assert.ok(files.every(file => !/\.(map|json|ts|sql|env)$/.test(file)), 'Unexpected public artifact')
for (const file of files.filter(file => /\.(js|html|css)$/.test(file))) {
  const contents = await readFile(new URL('./dist-demo/' + file.replaceAll('\\', '/'), import.meta.url), 'utf8')
  assert.doesNotMatch(contents, /\/api\/v1\/dashboard|X-Dashboard-CSRF|session-ended|DASHBOARD_NOT_CONFIGURED|VITE_DEMO_API_ORIGIN|onrender\.com|demo-build-sentinel\.invalid|fixture-secret-should-never-be-bundled|postgres(?:ql)?:\/\//, file)
}

const config = JSON.parse(await readFile(new URL('./vercel.json', import.meta.url), 'utf8'))
assert.equal(config.buildCommand, 'npm run build:demo')
assert.equal(config.outputDirectory, 'dist-demo')
assert.ok(config.rewrites.some(rewrite => rewrite.source === '/dashboard'))
assert.ok(config.rewrites.every(rewrite => rewrite.destination === '/index.html' && !rewrite.source.startsWith('/api')))
assert.match(config.headers.flatMap(entry => entry.headers).find(entry => entry.key === 'Content-Security-Policy').value, /connect-src 'none'/)

const vite = await preview({ mode: 'demo', build: { outDir: 'dist-demo' }, preview: { port: 0 } })
const origin = 'http://127.0.0.1:' + vite.httpServer.address().port
let browser
try {
  browser = await chromium.launch({ channel: process.env.DASHBOARD_BROWSER || 'chrome' })
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const requests = []
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/') || request.method() !== 'GET' ||
        ['fetch', 'xhr'].includes(request.resourceType())) {
      requests.push(url.pathname)
      return route.abort()
    }
    return route.continue()
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.goto(origin)
  await page.getByRole('heading', { level: 1, name: /From alert to verified recovery/ }).waitFor()
  const github = page.getByRole('link', { name: 'GitHub' })
  const repository = process.env.DEMO_GITHUB_REPOSITORY_URL?.replace(/\/$/, '')
  if (repository) assert.equal(await github.getAttribute('href'), repository)
  else assert.equal(await github.count(), 0)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: 'Switch to dark mode' }).click()
  assert.ok(await page.locator('html').evaluate(element => element.classList.contains('dark')))

  const architecture = page.getByRole('region', { name: 'System architecture' })
  await page.getByRole('link', { name: 'Architecture', exact: true }).click()
  await architecture.getByRole('button', { name: 'Collect', exact: true }).press('Enter')
  await architecture.getByRole('button', { name: 'Redis / BullMQ' }).first().click()
  await architecture.getByText('Job delivery', { exact: true }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  await page.setViewportSize({ width: 1365, height: 900 })
  const workflow = page.getByRole('region', { name: 'Backend workflow' })
  await workflow.getByRole('button', { name: 'Next step' }).click()
  await workflow.getByText('Step 2 of 11', { exact: true }).waitFor()
  await workflow.getByRole('button', { name: 'Recovery', exact: true }).click()
  await workflow.getByText('Step 11 of 11', { exact: true }).waitFor()
  assert.ok(await workflow.getByRole('button', { name: 'Next step' }).isDisabled())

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
  await page.getByRole('link', { name: 'Open dashboard' }).first().click()
  assert.ok(await page.locator('html').evaluate(element => element.classList.contains('dark')))
  await page.getByRole('heading', { name: 'Recent incidents' }).waitFor()
  await page.reload()
  await page.getByRole('heading', { name: 'Recent incidents' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.recharts-surface').first().waitFor()
  await page.getByRole('link', { name: 'Payment latency and recovery' }).click()
  await page.getByRole('heading', { name: 'Prometheus metrics' }).waitFor()
  await page.getByText('Sample values').click()
  await page.getByRole('cell', { name: '2425', exact: true }).waitFor()
  await page.getByRole('cell', { name: '4.75', exact: true }).waitFor()

  const errorIncident = '/incidents/23010000-0000-4000-8000-000000000001'
  await page.goto(origin + errorIncident + '/analysis')
  await page.getByText('Mocked RCA', { exact: true }).waitFor()
  await page.getByText('Evidence trace-1').click()
  await page.getByText(/A payment trace recorded HTTP 500/).waitFor()

  await page.goto(origin + '/executions')
  for (const action of ['request', 'approval', 'execution', 'recovery check']) {
    await page.getByRole('button', { name: 'Simulate ' + action }).click()
  }
  await page.getByText('Replay complete').waitFor()
  await page.getByRole('link', { name: 'View execution audit' }).first().click()
  await page.getByText('approved', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('approved', { exact: true }).waitFor()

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
  const closed = once(vite.httpServer, 'close')
  vite.httpServer.close()
  await closed
}
