import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'

const cases = {
  success: { rca: 'COMPLETED', recommendation: 'COMPLETED' },
  disabled: { rca: 'SKIPPED', recommendation: 'NOT_SCHEDULED' },
  quota: { rca: 'QUOTA_DEFERRED', recommendation: 'NOT_SCHEDULED' },
}
const switches = ['origin', 'output', ...Object.keys(cases)]
const { values } = parseArgs({
  options: {
    ...Object.fromEntries(switches.map(key => [key, { type: 'string' }])),
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log('node m221-screenshots.mjs --origin <loopback HTTP origin> --output <directory> --success <uuid> --disabled <uuid> --quota <uuid>')
  process.exit(0)
}
const selected = Object.entries(cases).filter(([name]) => values[name])
assert.ok(values.origin && values.output && selected.length, 'Supply origin, output and at least one incident ID. See --help.')
const url = new URL(values.origin)
assert.ok(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) &&
  url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password,
  'Use a loopback HTTP origin for the isolated dashboard.')
const { origin } = url
const api = '/api/v1/dashboard'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
for (const [name] of selected) assert.match(values[name], uuid)
assert.equal(new Set(selected.map(([name]) => values[name].toLowerCase())).size, selected.length,
  'Each case requires a distinct incident.')

const browser = await chromium.launch({ channel: process.env.DASHBOARD_BROWSER || 'chrome' })
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' })
  await context.route('**/*', route => {
    const request = route.request()
    return new URL(request.url()).origin === origin && request.method() === 'GET' ? route.continue() : route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.name))

  async function get(path) {
    const response = await context.request.get(origin + api + path, { maxRedirects: 0 })
    assert.equal(response.status(), 200, path)
    return response.json()
  }

  const captures = []
  for (const [name, expected] of selected) {
    const incidentId = values[name]
    const path = '/incidents/' + incidentId
    const pipelinePath = path + '/pipeline'
    const [response] = await Promise.all([
      page.waitForResponse(result => result.url() === origin + api + pipelinePath),
      page.goto(origin + path + '/analysis', { waitUntil: 'domcontentloaded' }),
    ])
    assert.equal(response.status(), 200, pipelinePath)
    const { collectionId, context: collection, stages } = await response.json()
    assert.match(collectionId, uuid)
    assert.equal(collection.state, 'COMPLETED', name + ' collection status')
    assert.ok(['COMPLETE', 'PARTIAL'].includes(collection.outcome))
    assert.ok(Number.isFinite(Date.parse(collection.finalizedAt)))
    assert.equal(stages.ANALYSIS?.state, 'COMPLETED', name + ' evidence analysis status')
    assert.match(stages.ANALYSIS.resultId, uuid)
    assert.equal(stages.RCA?.state, expected.rca, name + ' RCA status')
    assert.equal(stages.RECOMMENDATION?.state ?? 'NOT_SCHEDULED', expected.recommendation, name + ' recommendation status')

    const filter = '?incidentId=' + incidentId
    const [executions, plans] = await Promise.all([get('/executions' + filter), get('/plans' + filter)])
    assert.equal(executions.total, 0, name + ' remediation execution count')
    if (name === 'success') {
      assert.match(stages.RCA.resultId, uuid)
      assert.match(stages.RECOMMENDATION.resultId, uuid)
      assert.ok(plans.items.some(row => row.id === stages.RECOMMENDATION.resultId), 'Persisted plan is visible.')
    } else {
      assert.equal(plans.total, 0, name + ' remediation recommendation count')
    }

    const panel = page.getByRole('region', { name: 'Incident intelligence pipeline' })
    await page.getByRole('link', { name: 'AI analysis', exact: true })
      .and(page.locator('[aria-current="page"]')).waitFor()
    for (const [label, state] of [
      ['Evidence collection', collection.state],
      ['Evidence analysis', 'COMPLETED'],
      ['RCA generation', expected.rca],
      ['Remediation recommendation', expected.recommendation],
    ]) {
      await panel.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) })
        .locator('[data-status="' + state + '"]').waitFor()
    }
    await page.getByLabel('Analysis', { exact: true }).waitFor()
    if (name === 'success') await page.getByLabel('RCA report', { exact: true }).waitFor()
    if (collection.outcome === 'PARTIAL') await panel.getByText('Partial evidence').waitFor()
    if (name === 'quota' && stages.RCA.availableAt) {
      await panel.locator('time').waitFor()
      assert.equal(await panel.locator('time').getAttribute('datetime'), stages.RCA.availableAt)
    }
    captures.push([name, await page.screenshot({ animations: 'disabled' })])
    console.log(name + ' verified for incident ' + incidentId)
  }
  assert.deepEqual(pageErrors, [])
  await mkdir(values.output, { recursive: true })
  await Promise.all(captures.map(([name, data]) => writeFile(join(values.output, name + '.png'), data)))
} finally {
  await browser.close()
}
