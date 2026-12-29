import { expect, it } from 'vitest'
import type { Page } from '../api'
import type { Metric, Trace } from '../evidence/Signals'
import { audit, executions, featuredIncidents, incidents, memories, memoryExamples, plans, records, searches } from './data'
import type { MemoryPage, Search } from '../memoryTypes'
import { demoReader } from './reader'

type Context = { collectionId: string; status: string; windowStart: string; windowEnd: string }
type Claim = { evidenceIds: string[] }
type Report = {
  id: string; collectionId: string; evidenceAnalysisId: string
  result: { assessment: string; symptoms: Claim[]; hypotheses: Claim[]; supportedConclusions: Claim[] }
}
type Citation = { status: string; observations: { source: string; ref: string }[] }
type SignalPage<T> = Page<T> & { status: string }
const read = async <T,>(path: string) => await demoReader.read(path, new AbortController().signal) as T
const [checkout, latency, partial] = featuredIncidents.map(({ id }) => '/incidents/' + id)

it('resolves each mocked claim to evidence in the corresponding incident, snapshot and analysis', async () => {
  for (const path of [checkout, latency]) {
    const { items: reports } = await read<Page<Report>>(path + '/reports')
    const { items: contexts } = await read<Page<Context>>(path + '/contexts')
    expect(reports).toHaveLength(1)
    for (const report of reports) {
      const reportPath = path + '/reports/' + report.id
      const detail = await read<Report>(reportPath)
      expect(detail.result.assessment).toBe('Mocked RCA')
      expect(await read(path + '/analyses/' + detail.evidenceAnalysisId)).toMatchObject({ collectionId: detail.collectionId })
      expect(contexts.map(context => context.collectionId)).toContain(detail.collectionId)
      const snapshot = path + '/contexts/' + detail.collectionId
      const { items: metrics } = await read<Page<Metric>>(snapshot + '/metrics')
      const { items: traces } = await read<Page<Trace>>(snapshot + '/traces')
      const evidence = { metrics: metrics.map(metric => metric.name), traces: traces.map(trace => trace.traceId) }
      const { symptoms, hypotheses, supportedConclusions } = detail.result
      const ids = [...symptoms, ...hypotheses, ...supportedConclusions].flatMap(claim => claim.evidenceIds)
      expect(ids).not.toHaveLength(0)
      for (const id of ids) {
        const citation = await read<Citation>(reportPath + '/citations/' + id)
        expect(citation.status).toBe('RESOLVED')
        expect(citation.observations).not.toHaveLength(0)
        for (const { ref, source } of citation.observations) expect(evidence[source as keyof typeof evidence]).toContain(ref)
      }
    }
  }
})

it('keeps the documented recovery values and distinguishes omitted logs from a collector failure', async () => {
  for (const [path, values] of [[checkout, [1.527, 0]], [latency, [2425, 4.75]]] as const) {
    const { items: [context] } = await read<Page<Context>>(path + '/contexts')
    const { items: [series] } = await read<SignalPage<Metric>>(path + '/contexts/' + context.collectionId + '/metrics')
    expect(series.samples.map(sample => sample.value)).toEqual(values)
    expect(series.samples.every(sample => sample.timestamp >= context.windowStart && sample.timestamp <= context.windowEnd)).toBe(true)
  }
  for (const [path, status] of [[latency, 'MISSING'], [partial, 'FAILED']]) {
    const { items: [context] } = await read<Page<Context>>(path + '/contexts')
    expect(context.status).toBe('PARTIAL')
    expect(await read(path + '/contexts/' + context.collectionId + '/logs')).toMatchObject({ status, items: [] })
  }
  const { items: timeline } = await read<Page<{ type: string; at: string }>>(partial + '/timeline')
  expect(timeline.map(item => item.type)).toEqual(['COLLECTION_RECOVERED', 'COLLECTION_RETRY', 'ALERT_FIRING'])
  expect(timeline[0].at > timeline[1].at).toBe(true)
})

it('keeps remediation history joined to its demo plan, execution and incident', () => {
  for (const execution of executions) {
    expect(plans.find(plan => plan.id === execution.planId)?.incidentId).toBe(execution.incidentId)
    const matchingAudit = audit.filter(event => event.executionId === execution.id)
    expect(matchingAudit.every(event => event.incidentId === execution.incidentId && event.action === execution.action)).toBe(true)
    expect(matchingAudit[0]).toMatchObject({ type: 'RECOVERY_OBSERVED', recovery: execution.recovery })
    expect(matchingAudit.at(-1)).toMatchObject({ type: 'REQUESTED', at: execution.requestedAt })
    expect(matchingAudit.find(event => event.type === 'APPROVED')?.at).toBe(execution.approvedAt)
  }
})

it('uses synthetic identifiers and omits backend connection and credential fields', () => {
  const fixture = JSON.stringify({ incidents, records, plans, executions, audit, memories, searches: [...searches.values()] })
  const uuids = fixture.match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi) ?? []
  expect(uuids).not.toHaveLength(0)
  expect(uuids.every(id => /^23010000-0000-4000-8000-0+\d{1,2}$/.test(id))).toBe(true)
  expect(fixture).not.toMatch(/(?:https?|postgres(?:ql)?|redis):\/\/|"(?:authorization|csrfToken|password|apiKey)":|Bearer /i)
})

it('filters verified history locally without changing global statistics or mutating the corpus', async () => {
  const page = await read<MemoryPage>('/memory?limit=1&q=5xx')
  expect(page.total).toBe(2)
  expect(page.items).toHaveLength(1)
  expect(page.stats).toEqual({ active: 2, invalidated: 1, exact: 1, similar: 1, none: 2, avoided: 1 })
  expect(await read('/memory?q=5xx&limit=1&page=2')).toMatchObject({ items: [{ invalidated: true }] })
  const [first] = page.items
  first.sources.length = 0
  expect(await read('/memory?q=' + first.id)).toMatchObject({
    total: 1, items: [{ metric: '5xx_per_second', sources: ['metrics', 'traces'] }],
  })
  for (const suffix of ['?limit=51', '?page=0', '?q=' + 'x'.repeat(101), '?q=a&q=b', '/embed']) {
    await expect(read('/memory' + suffix)).rejects.toThrow()
  }
})

it('joins simulated decisions to plans, timeline, verified recoveries and current citations', async () => {
  const { items } = await read<MemoryPage>('/memory')
  for (const memory of items) {
    expect(executions.find(row => row.incidentId === memory.incidentId)).toMatchObject({
      action: memory.action, recovery: 'SYMPTOM_BELOW_THRESHOLD', updatedAt: memory.verifiedAt,
    })
    if (memory.threshold == null) throw new Error('Missing simulated threshold')
    expect(memory.before).toBeGreaterThan(memory.threshold)
    expect(memory.after).toBeLessThanOrEqual(memory.threshold)
  }
  for (const { id } of memoryExamples) {
    const path = '/incidents/' + id
    const { searches: [search] } = await read<{ searches: Search[] }>(path + '/memory')
    expect(plans.find(plan => plan.incidentId === id)).toMatchObject({ assessmentMode: search.mode, memoryId: search.memoryId })
    expect((await read<Page<{ type: string }>>(path + '/timeline')).items).toContainEqual(
      expect.objectContaining({ type: 'RETRIEVAL', at: search.createdAt }),
    )
    if (search.memoryId) {
      const origin = items.find(item => item.id === search.memoryId)!
      expect(origin.incidentId).not.toBe(id)
      expect(origin.verifiedAt < search.createdAt).toBe(true)
      expect(origin.invalidated).toBe(false)
      expect(executions.some(item => item.incidentId === id)).toBe(false)
    }
    const { items: [report] } = await read<Page<Report>>(path + '/reports')
    for (const claim of [...report.result.symptoms, ...report.result.supportedConclusions]) {
      for (const ref of claim.evidenceIds) {
        expect(await read(path + '/reports/' + report.id + '/citations/' + ref)).toMatchObject({ status: 'RESOLVED' })
      }
    }
  }
  expect(await read(partial + '/memory')).toEqual({ searches: [] })
})
