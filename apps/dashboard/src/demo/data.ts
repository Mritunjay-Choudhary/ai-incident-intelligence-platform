import type { Incident } from '../api'
import type { Audit, Execution, Plan } from '../History'
import type { Log, Metric, Trace } from '../evidence/Signals'

// Hand-curated projections of the synthetic acceptance summaries. All IDs and
// timestamps are demo values. Only explicitly noted measurements are retained.
const day = 86_400_000
const noon = Date.UTC(2026, 0, 14, 12)
export const activityEnd = '2026-01-14'

function incidentId(index: number) {
  return '23010000-0000-4000-8000-' + String(index).padStart(12, '0')
}

function iso(milliseconds: number) {
  return new Date(milliseconds).toISOString()
}

export const featuredIncidents = [
  { id: incidentId(1), label: 'HTTP 500 investigation and recovery', tab: 'analysis' },
  { id: incidentId(2), label: 'Payment latency and recovery', tab: 'metrics' },
  { id: incidentId(3), label: 'Partial evidence and retries', tab: 'analysis' },
]

type Scenario = {
  title: string
  severity: string
  status: string
  start: number
}

const scenarios: Scenario[] = [
  { title: 'Checkout HTTP 500 errors', severity: 'CRITICAL', status: 'RESOLVED', start: noon },
  { title: 'Slow payment authorization', severity: 'HIGH', status: 'RESOLVED', start: noon - day },
  { title: 'Partial evidence during checkout errors', severity: 'CRITICAL', status: 'FIRING', start: noon - 2 * day },
  { title: 'Intermittent payment errors', severity: 'MEDIUM', status: 'OPEN', start: noon - 3 * day },
  { title: 'Elevated checkout latency', severity: 'HIGH', status: 'ACKNOWLEDGED', start: noon - 4 * day },
  { title: 'Payment queue delay', severity: 'LOW', status: 'CLOSED', start: noon - 5 * day },
  { title: 'Checkout error burst after baseline', severity: 'HIGH', status: 'RESOLVED', start: noon - 5 * day - 3_600_000 },
  { title: 'Payment traces incomplete', severity: 'MEDIUM', status: 'OPEN', start: noon - 6 * day },
  { title: 'Authorization latency at low traffic', severity: 'MEDIUM', status: 'CLOSED', start: noon - 7 * day },
  { title: 'Transient payment telemetry gap', severity: 'LOW', status: 'RESOLVED', start: noon - 8 * day },
  { title: 'Recovery observation delayed', severity: 'MEDIUM', status: 'ACKNOWLEDGED', start: noon - 9 * day },
  { title: 'Checkout timeout exercise', severity: 'HIGH', status: 'RESOLVED', start: noon - 9 * day - 3_600_000 },
  { title: 'Authorization response time increased', severity: 'HIGH', status: 'RESOLVED', start: noon - 10 * day },
  { title: 'Payment report deferred', severity: 'LOW', status: 'CLOSED', start: noon - 11 * day },
  { title: 'Low-volume checkout retries', severity: 'LOW', status: 'RESOLVED', start: noon - 12 * day },
  { title: 'Early payment error exercise', severity: 'HIGH', status: 'RESOLVED', start: noon - 13 * day },
]

export const incidents: Incident[] = scenarios.map(({ title, severity, status, start }, index) => {
  const updatedAt = iso(start + 600_000)
  return {
    id: incidentId(index + 1), title: index < 3 ? title : title + ' (illustrative)',
    service: 'payment-service', severity, status, startedAt: iso(start), updatedAt,
    resolvedAt: status === 'RESOLVED' ? updatedAt : null, alertCount: 1,
  }
})

export const records: Record<string, unknown> = {}
export const plans: Plan[] = []
export const executions: Execution[] = []
export const audit: Audit[] = []

for (const [index, incident] of incidents.entries()) {
  const path = '/incidents/' + incident.id
  const latency = index === 1
  const partial = index === 2
  const start = scenarios[index].start
  const at = (minutes: number) => iso(start + minutes * 60_000)
  const alertId = 'demo-alert-' + (index + 1)
  const settled = incident.resolvedAt != null || incident.status === 'CLOSED'
  records[path + '/alerts'] = [{
    id: alertId,
    alertName: latency ? 'HighPaymentServiceP95Latency' : index < 3 ? 'HighPaymentServiceErrorRate' : 'PaymentExerciseAlert',
    currentStatus: settled ? 'RESOLVED' : 'FIRING',
    startsAt: incident.startedAt,
    endsAt: settled ? incident.updatedAt : null,
  }]
  const events = [{
    id: alertId + '-firing', at: incident.startedAt, type: 'ALERT_FIRING',
    description: [
      'Reconstructed checkout case. Alert and log context draw on the pipeline acceptance test, with measurements and remediation history from separate isolated tests.',
      'Reconstructed alert for the isolated latency and lost-acknowledgement test.',
      'Reconstructed alert for the isolated partial-collection and retry test.',
    ][index] ?? 'Illustrative incident for browsing and pagination.',
  }]
  if (settled) events.unshift({
    id: alertId + '-resolved', at: incident.updatedAt, type: 'ALERT_RESOLVED',
    description: index < 3 ? 'Payment traffic returned to baseline during acceptance.' : 'Illustrative resolution.',
  })
  records[path + '/timeline'] = events
  if (index >= 3) continue

  const collectionId = 'demo-snapshot-' + (index + 1)
  const contextPath = path + '/contexts/' + collectionId
  const analysisId = 'demo-analysis-' + (index + 1)
  const reportId = 'demo-report-' + (index + 1)
  const analysisPath = path + '/analyses/' + analysisId
  const reportPath = path + '/reports/' + reportId
  const status = partial || latency ? 'PARTIAL' : 'COMPLETE'

  const recoveryCollectionId = collectionId + '-recovery'
  const snapshots = [{ collectionId, capturedAt: at(3), status, windowStart: at(-1), windowEnd: at(3) }]
  if (!partial) snapshots.unshift({
    collectionId: recoveryCollectionId, capturedAt: at(9), status, windowStart: at(-1), windowEnd: at(9),
  })
  records[path + '/contexts'] = snapshots
  const metric: Metric = {
    name: partial ? 'illustrative_payment_5xx_rate' : latency ? 'payment_p95_latency' : 'payment_5xx_rate',
    unit: latency ? 'milliseconds' : 'requests_per_second',
    route: '/api/payments', statusCode: latency ? null : 500,
    status: 'SUCCESS', part: 1, parts: 1,
    samples: partial
      ? [{ timestamp: at(-1), value: 0 }, { timestamp: at(2), value: 1.2 }]
      : [{ timestamp: at(2), value: latency ? 2425 : 1.527 }],
  }
  const traceId = 'demo-trace-' + (index + 1)
  const trace: Trace = {
    traceId, complete: true,
    spans: [{
      spanId: 'demo-span-payment', parentSpanId: null, parentTraceId: null,
      startedAt: at(2), durationMicroseconds: latency ? 1_802_000 : 5_000,
      operation: 'POST /api/payments', service: incident.service, error: !latency,
    }],
  }
  const log: Log = {
    timestamp: at(2), severity: 'ERROR', message: 'Illustrative log entry. The separate pipeline acceptance recorded 378 sandbox payment error logs.',
    method: 'POST', route: '/api/payments', statusCode: 500, durationMs: null, traceId: null,
  }
  records[contextPath + '/metrics'] = { items: [metric], status: 'SUCCESS', truncated: false }
  records[contextPath + '/logs'] = { items: partial || latency ? [] : [log], status: partial ? 'FAILED' : latency ? 'MISSING' : 'SUCCESS', truncated: false }
  records[contextPath + '/traces'] = { items: [trace], status: 'SUCCESS', truncated: false }
  if (!partial) {
    const recoveryPath = path + '/contexts/' + recoveryCollectionId
    const comparison = { ...metric, samples: [...metric.samples, { timestamp: at(8), value: latency ? 4.75 : 0 }] }
    records[recoveryPath + '/metrics'] = { items: [comparison], status: 'SUCCESS', truncated: false }
    records[recoveryPath + '/logs'] = records[contextPath + '/logs']
    records[recoveryPath + '/traces'] = records[contextPath + '/traces']
  }

  const recorded = { state: 'COMPLETED' }
  records[path + '/pipeline'] = {
    context: partial
      ? { state: 'RETRYING', outcome: 'PARTIAL', attempts: 2, availableAt: at(4), failureMessage: 'Log source unavailable. Successful metrics and traces retained.' }
      : { state: 'RECORDED', outcome: status },
    stages: partial ? {} : { ANALYSIS: recorded, RCA: recorded, RECOMMENDATION: recorded },
  }
  if (partial) {
    events.unshift(
      {
        id: alertId + '-collection-recovered', at: at(5), type: 'COLLECTION_RECOVERED',
        description: 'The isolated test recovered logs on attempt 3 of 5 and preserved existing evidence. The pipeline tab shows the earlier partial checkpoint.',
      },
      {
        id: alertId + '-retry', at: at(4), type: 'COLLECTION_RETRY',
        description: 'The collection retried the failed log source and kept metrics and traces.',
      },
    )
    records[path + '/analyses'] = []
    records[path + '/reports'] = []
    continue
  }

  const finding = {
    id: analysisId, collectionId, createdAt: at(4), processorVersion: 'demo',
    stale: false, findings: [{ source: 'metrics', code: latency ? 'LATENCY_INCREASE' : 'HTTP_5XX_INCREASE' }],
    limitations: [
      'Measurements from the isolated test summary have reconstructed timestamps and trace structure.',
      ...(latency ? ['The public latency case omits logs.'] : ['The illustrative log represents a separate pipeline acceptance test.']),
    ],
    truncated: false,
  }
  const statement = latency
    ? 'Recorded payment p95 fell from 2,425 ms to 4.75 ms after recovery.'
    : 'Recorded payment errors fell from 1.527 HTTP 5xx/s to 0/s after recovery.'
  const symptom = latency
    ? 'Recorded payment p95 reached 2,425 ms during the latency exercise.'
    : 'Recorded payment error rate reached 1.527 HTTP 5xx/s during the error exercise.'
  const investigate = latency ? 'Compare payment p95 before and after the change.' : 'Verify the error rate after payment traffic resumes.'
  const report = {
    id: reportId, evidenceAnalysisId: analysisId, collectionId, createdAt: at(5),
    processorVersion: 'demo', state: 'COMPLETED', promptVersion: 'offline-mock', schemaVersion: 'demo',
    stale: false,
    result: {
      assessment: 'Mocked RCA',
      summary: latency ? 'The test result is consistent with the injected payment delay.' : 'The test result is consistent with the injected checkout fault.',
      symptoms: [{ statement: symptom, evidenceIds: ['metric-1'] }],
      hypotheses: [{ statement: latency ? 'The injected delay explains the slower payment span.' : 'The injected error explains the payment span returning HTTP 500.', evidenceIds: ['trace-1'], confidence: 'moderate' }],
      supportedConclusions: [],
      missingEvidence: ['The public fixture retains representative evidence and acceptance summaries.'],
      recommendedInvestigations: [investigate],
    },
  }
  records[path + '/analyses'] = [finding]
  records[analysisPath] = finding
  records[path + '/reports'] = [report]
  records[reportPath] = report
  records[reportPath + '/citations/metric-1'] = {
    status: 'RESOLVED', observations: [{ source: 'metrics', ref: metric.name, summary: symptom }],
  }
  records[reportPath + '/citations/trace-1'] = {
    status: 'RESOLVED',
    observations: [{
      source: 'traces', ref: traceId, summary: latency
        ? 'Recorded payment span duration was 1,802 ms.'
        : 'A payment trace recorded HTTP 500. The displayed span timing is illustrative.',
    }],
  }

  const planId = 'demo-plan-' + (index + 1)
  const executionId = String(index + 1).padStart(64, '0')
  const action = latency ? 'PROPOSE_DISABLE_SIMULATED_LATENCY' : 'PROPOSE_DISABLE_SIMULATED_ERROR'
  const recovery = 'SYMPTOM_BELOW_THRESHOLD'
  const parent = { incidentId: incident.id, incidentTitle: incident.title }
  plans.push({
    ...parent, id: planId, rootCauseAnalysisId: reportId, engineVersion: 'demo',
    policyVersion: 'demo', catalogVersion: 'demo', createdAt: at(5), limitations: [],
    recommendations: [{
      priority: 1, actionType: action, kind: 'CONDITIONAL_CORRECTION', support: 'Recorded test evidence',
      expiresAt: at(20), expired: true,
    }, {
      priority: 2, actionType: investigate, kind: 'INVESTIGATION', support: 'Mocked RCA',
      expiresAt: null, expired: false,
    }],
  })
  executions.push({
    ...parent, id: executionId, planId, action, target: 'Payment simulator exercise',
    state: 'APPLIED', requestedAt: at(6), approvedAt: at(7), updatedAt: at(9), expiresAt: at(20),
    policyVersion: 'demo', recovery,
  })
  const lifecycle = latency
    ? ['REQUESTED', 'APPROVED', 'EXECUTING', 'UNCERTAIN', 'RECONCILED', 'RECOVERY_OBSERVED']
    : ['REQUESTED', 'APPROVED', 'EXECUTING', 'APPLIED', 'RECONCILED', 'RECOVERY_OBSERVED']
  audit.push(...lifecycle.map((type, position) => ({
    ...parent, id: 'demo-audit-' + (index + 1) + '-' + position, executionId,
    action, type, at: at([6, 7, 7.25, 7.5, 8, 9][position]),
    ...(type === 'RECOVERY_OBSERVED' ? { recovery } : {}),
  })).reverse())
  events.splice(1, 0, {
    id: alertId + '-recovery', at: at(9), type: 'RECOVERY_OBSERVED', description: statement,
  })
}
