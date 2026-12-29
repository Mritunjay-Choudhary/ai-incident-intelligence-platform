// Run against the production build, real proxy and Express routes. All state,
// identities, fault responses and observations are private to this process.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { dashboardFixture } from '../incident-ingestion/fixtures/dashboard.js'
import { createAccount } from '../incident-ingestion/src/dashboard/accounts.js'
import { dashboardRouter } from '../incident-ingestion/src/dashboard/router.js'
import { RemediationError } from '../incident-ingestion/src/remediation/executionPolicy.js'

const express = createRequire(new URL('../incident-ingestion/package.json', import.meta.url))('express')
const data = await dashboardFixture({ freshPlan: true })
let api, vite, browser
try {
  const roles = ['viewer', 'operator', 'approver']
  const passwords = new Map(roles.map(role => [role, randomBytes(20).toString('hex')]))
  const accounts = await Promise.all(roles.map(role => createAccount(role, role, passwords.get(role))))
  const token = randomBytes(32).toString('hex')
  let dispatches = 0
  let fault = {
    instanceId: randomUUID(), revision: randomUUID(), observedAt: data.now,
    enabled: true, changedAt: data.now - 120000,
  }
  const controller = {
    profile: 'local', enabled: true,
    readFault: async () => fault,
    observePayments: async () => ({ status: fault.enabled ? 'SYMPTOM_PRESENT' : 'PENDING_WINDOW', at: data.now }),
    async disableFault(row) {
      dispatches++
      fault = { ...fault, revision: randomUUID(), enabled: false, lastExecutionId: row.id, changedAt: data.now }
      throw new RemediationError('SIMULATOR_TIMEOUT')
    },
  }
  const app = express()
  const legacy = dashboardRouter(data.prisma, { token, users: '', mutationsEnabled: false, clock: () => data.now })
  const managed = dashboardRouter(data.prisma, {
    token, controller, users: JSON.stringify(accounts), mutationsEnabled: true, clock: () => data.now,
  })
  let dashboard = legacy
  app.use('/api/v1/dashboard', (req, res, next) => dashboard(req, res, next))
  api = app.listen(0, '127.0.0.1')
  await once(api, 'listening')
  process.env.DASHBOARD_TOKEN = token
  process.env.DASHBOARD_API_PORT = String(api.address().port)
  process.env.DASHBOARD_COMPOSE = 'false'
  vite = await preview({ preview: { port: 0 } })
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port
  browser = await chromium.launch({ channel: process.env.DASHBOARD_BROWSER || 'chrome' })
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  page.on('response', response => {
    if (response.status() >= 400) errors.push([response.request().method(), new URL(response.url()).pathname, response.status()])
  })
  const button = name => page.getByRole('button', { name, exact: true })
  async function login(role) {
    await page.getByLabel('Username').fill(role)
    await page.getByLabel('Password').fill(passwords.get(role))
    await button('Sign in').click()
    await button('Sign out').waitFor()
    const [cookie] = await page.context().cookies(origin + '/api/v1/dashboard/session')
    assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === 'Strict')
  }
  async function fits() {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  try {
    await page.goto(origin)
    await page.getByText('Read-only access').waitFor()
    await page.getByText('Elevated payment error rate').first().waitFor()
    assert.equal(await button('Sign out').count(), 0)
    dashboard = managed
    await page.goto(origin + '/plans')
    await login('viewer')
    await page.getByRole('link', { name: 'Incident Memory', exact: true }).click()
    await page.getByText('No verified recoveries on this page').waitFor()
    await page.getByText('LLM calls avoided', { exact: true }).waitFor()
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Remediation' }).click()
    await page.getByText(data.plan.id, { exact: true }).waitFor()
    assert.equal(await button('Request execution').count(), 0)
    const other = await page.context().newPage()
    await other.goto(origin + '/plans')
    await other.getByText(data.plan.id, { exact: true }).waitFor()
    await button('Sign out').click()
    await other.getByLabel('Username').waitFor({ timeout: 8000 })
    await other.close()
    await login('operator')
    await button('Request execution').click()
    await page.getByText('Awaiting independent approval.').waitFor()
    await button('Sign out').click()
    await login('approver')
    await page.getByText(fault.revision).waitFor()
    const citation = page.locator('details').filter({ hasText: /Evidence E\d+/ }).first()
    await citation.locator('summary').click()
    await citation.locator('code').first().waitFor()
    await page.setViewportSize({ width: 375, height: 812 })
    await fits()
    await page.setViewportSize({ width: 1280, height: 800 })
    await button('Approve').click()
    await page.locator('[data-status="APPROVED"]').first().waitFor()
    assert.equal(await button('Execute').count(), 0)
    assert.equal(dispatches, 0)
    await button('Sign out').click()
    await login('operator')
    await button('Execute').click()
    await button('Confirm execution').waitFor()
    assert.equal(dispatches, 0)
    await button('Confirm execution').click()
    await page.getByText(/Dispatch is unresolved/).waitFor()
    await page.reload()
    await button('Reconcile').click()
    await page.getByText(/Change applied/).waitFor()
    assert.equal(dispatches, 1)
    await fits()
    await page.setViewportSize({ width: 375, height: 812 })
    await fits()
    await page.getByRole('link', { name: 'View execution audit' }).click()
    await page.getByText(/RECONCILED/i).first().waitFor()
    await fits()
    assert.deepEqual(errors, [])
    console.log('Passed Chrome dashboard login, viewer, request, independent approval, confirmation, uncertain, reconciliation and mobile audit checks.')
  } catch (error) {
    console.error('Browser HTTP and page errors', errors)
    throw error
  }
} finally {
  await browser?.close()
  await vite?.close()
  api?.close()
  await data.close()
}
