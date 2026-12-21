// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { Evidence } from './Evidence'
import { TraceWaterfall } from './evidence/Signals'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function page(items:unknown[], total=items.length, page=1, limit=10) {
  return {items,total,page,limit}
}
const snapshot = {collectionId:'sample',status:'PARTIAL',capturedAt:'2026-09-30T00:00:00Z'}
function show(tab:'logs'|'metrics'|'analysis', route:(path:string)=>unknown) {
  const get = vi.fn(async (path:string) => Response.json(
    path.includes('/contexts?') ? page([snapshot]) : route(path)
  ))
  vi.stubGlobal('fetch',get)
  render(<QueryClientProvider client={new QueryClient()}>
    <Evidence incidentId="example" tab={tab}/>
  </QueryClientProvider>)
  return get
}

it('preserves zero and undefined values with exact sample times and units', async () => {
  vi.stubGlobal('ResizeObserver',class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,500,212))
  show('metrics', () => ({
    ...page([{name:'Duration',unit:'seconds',status:'SUCCESS',samples:[
      {timestamp:'2026-09-30T00:00:00.019Z',value:0},
      {timestamp:'2026-09-30T00:00:01.019Z',value:null},
      {timestamp:'2026-09-30T00:00:02.019Z',value:0.01},
    ]}]), status:'PARTIAL',
  }))
  fireEvent.click(await screen.findByText('Sample values'))
  expect(screen.getByText('2026-09-30T00:00:01.019Z')).toBeVisible()
  expect(screen.getByText('Undefined')).toBeVisible()
  expect(screen.getByRole('columnheader',{name:'seconds'})).toBeVisible()
  expect(screen.getByRole('cell',{name:'0'})).toBeVisible()
  expect(screen.getByText(/Only part/)).toBeVisible()
})

it('filters paginated logs and resets to the first page on filter change', async () => {
  show('logs', path => {
    const params = new URL(path,'http://localhost').searchParams
    const n = Number(params.get('page'))
    return { ...page([{message:(params.get('level') || 'All') + ' page ' + n}],21,n,20),status:'SUCCESS' }
  })
  fireEvent.click(await screen.findByLabelText('Next page'))
  await screen.findByText('All page 2')
  fireEvent.change(screen.getByLabelText('Log severity'), {target:{value:'ERROR'}})
  expect(await screen.findByText('ERROR page 1')).toBeVisible()
})

it('distinguishes unavailable API and failed collection', async () => {
  let available = false
  show('logs',() => {
    if (!available) throw new Error('internal connection error')
    return {...page([]),status:'FAILED'}
  })
  expect(await screen.findByRole('alert')).toHaveTextContent('Evidence unavailable')
  expect(screen.queryByText(/internal connection/)).toBeNull()
  available = true
  fireEvent.click(screen.getByText('Retry'))
  await screen.findByText(/Collection failed/)
})

it('loads historical versions and resolves citations only when opened', async () => {
  const records = ['new','old'].map(id => ({id,createdAt:id,state:'COMPLETED',promptVersion:'v1'}))
  const get = show('analysis',path => {
    if (path.endsWith('/pipeline')) return {context:{state:'RECORDED',outcome:'PARTIAL'}, stages:{}}
    if (path.includes('/analyses?')) return page([])
    if (path.includes('/reports?')) return page(records)
    if (path.endsWith('/citations/E1')) return {status:'STALE',observations:[]}
    if (path.endsWith('/citations/E2')) return {status:'RESOLVED',observations:[
      {source:'logs',ref:'/logsData/entries/0',summary:'Payment failed'},
    ]}
    return {stale:path.endsWith('/old'),result:{
      summary:path.endsWith('/old') ? 'Older report' : 'Recent report', symptoms:[], supportedConclusions:[],
      hypotheses:[{statement:'Timeout',evidenceIds:['E1','E2']}], missingEvidence:[], recommendedInvestigations:[],
    }}
  })
  await screen.findByText('Recent report')
  const pipeline = within(screen.getByRole('region',{name:'Incident intelligence pipeline'}))
  expect(pipeline.getByText('Snapshot recorded')).toBeVisible()
  expect(pipeline.getAllByText('Not scheduled')).toHaveLength(3)
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'old'}})
  await screen.findByText('Older report')
  expect(screen.getByText(/Stale evidence/)).toBeVisible()
  expect(get.mock.calls.some(([path])=>path.includes('/citations/'))).toBe(false)
  fireEvent.click(screen.getByText('Evidence E1'))
  expect(await screen.findByText(/Stale citation/)).toBeVisible()
  fireEvent.click(screen.getByText('Evidence E2'))
  expect(await screen.findByText('Payment failed')).toBeVisible()
})

it('shows pipeline states from the API alongside partial collection', async () => {
  show('analysis', path => path.endsWith('/pipeline') ? {
    context:{state:'COMPLETED',outcome:'PARTIAL'},
    stages:{
      ANALYSIS:{state:'COMPLETED'},
      RCA:{state:'QUOTA_DEFERRED',availableAt:'2026-12-22T00:00:00.000Z'},
    },
  } : page([]))
  const pipeline = within(screen.getByRole('region',{name:'Incident intelligence pipeline'}))
  expect(await pipeline.findByText('Quota deferred')).toBeVisible()
  expect(pipeline.getByText(/Retry eligible/).querySelector('time')).toHaveAttribute('datetime','2026-12-22T00:00:00.000Z')
  expect(pipeline.getByText('Partial evidence')).toBeVisible()
  expect(pipeline.getByText('Not scheduled')).toBeVisible()
})

it('shows an uncertain RCA with no recommendation', async () => {
  show('analysis', path => path.endsWith('/pipeline') ? {
    context:{state:'FAILED',outcome:'FAILED'},
    stages:{ ANALYSIS:{state:'COMPLETED'}, RCA:{state:'UNCERTAIN'} },
  } : page([]))
  const pipeline = within(screen.getByRole('region',{name:'Incident intelligence pipeline'}))
  expect(await pipeline.findByText('Uncertain')).toBeVisible()
  expect(pipeline.getByText('Failed')).toBeVisible()
  expect(pipeline.getByText('Not scheduled')).toBeVisible()
  expect(pipeline.queryByText(/Retry eligible/)).toBeNull()
})

it('shows retry attempts and failure details without exposing execution controls', async () => {
  show('analysis', path => path.endsWith('/pipeline') ? {
    context:{state:'COMPLETED',outcome:'PARTIAL'},
    stages:{
      ANALYSIS:{
        state:'RETRYING', attempts:2, availableAt:'2026-12-22T00:00:00.000Z',
        failureMessage:'The last stage attempt encountered a temporary failure.',
      },
    },
  } : page([]))
  const pipeline = within(screen.getByRole('region',{name:'Incident intelligence pipeline'}))
  expect(await pipeline.findByText('Retrying')).toBeVisible()
  expect(pipeline.getByText('Attempts 2')).toBeVisible()
  expect(pipeline.getByText('The last stage attempt encountered a temporary failure.')).toBeVisible()
  expect(pipeline.getByText(/Retry eligible/).querySelector('time')).toHaveAttribute('datetime','2026-12-22T00:00:00.000Z')
  expect(pipeline.queryByRole('button')).toBeNull()
})

it('orders child spans after their parent and retains microsecond offsets', () => {
  const span = {service:'payments',parentTraceId:null,durationMicroseconds:5,error:false}
  render(<TraceWaterfall trace={{traceId:'a',complete:false,spans:[
    {...span,spanId:'child',parentSpanId:'root',startedAt:'2026-09-30T00:00:00.000002Z',operation:'Child'},
    {...span,spanId:'root',parentSpanId:null,startedAt:'2026-09-30T00:00:00.000001Z',operation:'Root'},
  ]}}/>)
  expect(screen.getAllByRole('row')[1]).toHaveTextContent('Root')
  expect(screen.getByText('+1 µs')).toBeVisible()
  fireEvent.click(screen.getByText(/↳/))
  expect(screen.getByText('Parent root')).toBeVisible()
})
