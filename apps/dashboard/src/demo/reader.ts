import type { DashboardReader } from '../dataAccess'
import type { Incident, Page } from '../api'
import type { Summary } from '../Incidents'
import { activityEnd, audit, executions, incidents, memories, plans, records, searches } from './data'

const severityOrder = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']
const activeStatuses = ['OPEN', 'FIRING', 'ACKNOWLEDGED']
const incidentById = new Map(incidents.map(incident => [incident.id, incident]))

function paginate<T>(items: readonly T[], params: URLSearchParams, maxPage = 1000): Page<T> {
  const page = Number(params.get('page') ?? 1)
  const limit = Number(params.get('limit') ?? 20)
  if (!Number.isSafeInteger(page) || page < 1 || page > maxPage ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('400')
  return { items: items.slice((page - 1) * limit, page * limit), page, limit, total: items.length }
}

function listMemory(params: URLSearchParams) {
  for (const [key, value] of params) {
    if (!['page', 'limit', 'q'].includes(key) || params.getAll(key).length > 1 ||
      !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value) ||
      (key !== 'q' && !/^[1-9]\d*$/.test(value))) throw new Error('400')
  }
  if (Number(params.get('limit')) > 50) throw new Error('400')
  const term = params.get('q')?.trim().toLowerCase() ?? ''
  const items = memories.filter(row => [
    row.id, row.incidentId, 'payment-service', row.action, row.action.replaceAll('_', ' '),
    row.metric, '/api/payments', ...row.sources,
  ].join(' ').toLowerCase().includes(term))
  const decisions = [...searches.values()]
  const count = (classification: string) => decisions.filter(row => row.classification === classification).length
  const invalidated = memories.filter(row => row.invalidated).length
  return {
    ...paginate(items, params, 10000),
    stats: {
      active: memories.length - invalidated, invalidated, exact: count('EXACT_MATCH'),
      similar: count('SIMILAR_MATCH'), none: count('NO_MATCH'),
      avoided: decisions.filter(row => row.mode === 'REUSED').length,
    },
  }
}

function listIncidents(params: URLSearchParams) {
  const status = params.get('status')
  const severity = params.get('severity')
  const service = params.get('service')
  const q = params.get('q')?.trim().toLowerCase()
  const sort = params.get('sort') ?? 'startedAt'
  const order = params.get('order') ?? 'desc'
  if (!['startedAt', 'updatedAt', 'severity'].includes(sort) || !['asc', 'desc'].includes(order) ||
      (status && ![...activeStatuses, 'RESOLVED', 'CLOSED'].includes(status)) ||
      (severity && !severityOrder.includes(severity))) throw new Error('400')
  const items = incidents.filter(incident =>
    (!status || status === incident.status) &&
    (!severity || severity === incident.severity) &&
    (!service || service === incident.service) &&
    (!q || incident.title.toLowerCase().includes(q) || incident.service.toLowerCase().includes(q) || incident.id === q)
  )
  const compare = (left: Incident, right: Incident) => sort === 'severity'
    ? severityOrder.indexOf(left.severity) - severityOrder.indexOf(right.severity)
    : left[sort as 'startedAt' | 'updatedAt'].localeCompare(right[sort as 'startedAt' | 'updatedAt'])
  items.sort((a, b) => (order === 'asc' ? 1 : -1) * (compare(a, b) || a.id.localeCompare(b.id)))
  return paginate(items, params)
}

function overview(): Summary {
  const active = incidents.filter(row => activeStatuses.includes(row.status))
  const resolved = incidents.filter(row => row.status === 'RESOLVED')
  const end = Date.parse(activityEnd)
  return {
    total: incidents.length,
    active: active.length,
    criticalActive: active.filter(row => row.severity === 'CRITICAL').length,
    resolved: resolved.length,
    recent: [...incidents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)).slice(0, 6),
    activity: Array.from({ length: 14 }, (_, index) => {
      const date = new Date(end - (13 - index) * 86_400_000).toISOString().slice(0, 10)
      return {
        date,
        started: incidents.filter(row => row.startedAt.startsWith(date)).length,
        resolved: incidents.filter(row => row.resolvedAt?.startsWith(date)).length,
      }
    }),
  }
}

type SignalPage = {
  items: readonly { severity?: string; message?: string; route?: string | null; traceId?: string | null }[]
  status: string
  truncated: boolean
}

function signalPage(value: SignalPage, source: string, params: URLSearchParams) {
  const level = params.get('level')
  const search = params.get('q')?.trim().toLowerCase()
  const items = source === 'logs' ? value.items.filter(log =>
    (!level || log.severity === level) &&
    (!search || [log.message, log.route, log.traceId].some(field => field?.toLowerCase().includes(search)))
  ) : value.items
  return { ...paginate(items, params), status: value.status, truncated: value.truncated }
}

function read(path: string) {
  const [pathname, query] = path.split('?', 2)
  const params = new URLSearchParams(query)
  if (pathname === '/overview') return overview()
  if (pathname === '/memory') return listMemory(params)
  if (pathname === '/incidents') return listIncidents(params)
  const incidentId = params.get('incidentId')
  const executionId = params.get('executionId')
  if (pathname === '/plans') return paginate(plans.filter(row => !incidentId || row.incidentId === incidentId), params)
  if (pathname === '/executions') return paginate(executions.filter(row => !incidentId || row.incidentId === incidentId), params)
  if (pathname === '/audit') return paginate(audit.filter(row =>
    (!incidentId || row.incidentId === incidentId) && (!executionId || row.executionId === executionId)
  ), params)

  const match = /^\/incidents\/([a-f0-9-]{36})(?:\/(.+))?$/i.exec(pathname)
  const incident = match && incidentById.get(match[1].toLowerCase())
  if (!match || !incident) throw new Error('404')
  const section = match[2]
  if (!section) return incident
  if (section === 'memory') {
    if (params.size) throw new Error('400')
    const search = searches.get(incident.id)
    return { searches: search ? [search] : [] }
  }
  const key = '/incidents/' + incident.id + '/' + section
  const value = Object.hasOwn(records, key) ? records[key] : undefined
  if (['alerts', 'timeline', 'contexts', 'analyses', 'reports'].includes(section)) {
    return paginate(Array.isArray(value) ? value : [], params)
  }
  // Older illustrative incidents have no retained pipeline details.
  if (section === 'pipeline' && !value) return { context: { state: 'NOT_SCHEDULED', outcome: null }, stages: {} }
  if (value === undefined) throw new Error('404')
  const source = /^contexts\/[^/]+\/(metrics|logs|traces)$/.exec(section)?.[1]
  return source ? signalPage(value as SignalPage, source, params) : value
}

export const demoReader: DashboardReader = {
  async read(path, signal) {
    signal.throwIfAborted()
    return structuredClone(read(path))
  },
}
