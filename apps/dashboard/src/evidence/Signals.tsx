import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

export type Metric = {
  name:string; unit:string; route:string|null; statusCode:number|null; status:string
  part:number; parts:number; samples:{timestamp:string;value:number|null}[]
}
export type Log = {
  timestamp:string; severity:string; message:string; method:string|null; route:string|null
  statusCode:number|null; durationMs:number|null; traceId:string|null
}
type Span = {
  spanId:string; parentSpanId:string|null; parentTraceId:string|null; startedAt:string
  durationMicroseconds:number; operation:string; service:string; error:boolean
}
export type Trace = { traceId:string; complete:boolean; spans:Span[] }

function timeLabel(timestamp:number) {
  return new Date(timestamp).toISOString().slice(11,19)
}

export function Measurements({ metric }: { metric: Metric }) {
  const data = metric.samples.map(sample => ({ ...sample, time:Date.parse(sample.timestamp) }))
  const gaps = data.filter(item => item.value === null).length
  return <article className="ev-stack ev-separator">
    <div className="ev-row">
      <h3 title={metric.name}>{metric.name.replaceAll('_',' ')}</h3>
      <span className="badge">{metric.unit.replaceAll('_',' ')}</span>
      {metric.route} {metric.statusCode}
      {metric.parts > 1 && <span>Part {metric.part} of {metric.parts}</span>}
    </div>
    {metric.status === 'FAILED' && <span>Query failed</span>}
    {!data.length ? <span>No samples</span> : <>
      <div className="muted">UTC · {data.length} samples · {gaps} undefined</div>
      {data.length > gaps && <ResponsiveContainer width="100%" height={212} minWidth={0}>
        <LineChart data={data} margin={{right:32,top:10}}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis type="number" dataKey="time" domain={['dataMin','dataMax']} tickFormatter={timeLabel}
            tick={{fill:'var(--muted-foreground)'}}
            minTickGap={24} axisLine={false} tickLine={false} fontSize={11} />
          <YAxis axisLine={false} tickLine={false} width={56} fontSize={11}
            tick={{fill:'var(--muted-foreground)'}}
            tickFormatter={value => String(Number(Number(value).toPrecision(3)))} />
          <Tooltip labelFormatter={value => new Date(Number(value)).toISOString()}
            contentStyle={{background:'var(--card)', borderColor:'var(--border)', borderRadius:8}} />
          <Line dataKey="value" name={metric.unit.replaceAll('_',' ')} isAnimationActive={false}
            type="linear" stroke="var(--primary)" strokeWidth={2} dot={{r:2}} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>}
      <details>
        <summary>Sample values</summary>
        <div className="table-wrap ev-scroll">
          <table><thead><tr><th>Timestamp</th><th>{metric.unit.replaceAll('_',' ')}</th></tr></thead>
            <tbody>{data.map((sample,index) => <tr key={index}>
              <td>{sample.timestamp}</td><td>{sample.value ?? 'Undefined'}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>
    </>}
  </article>
}

export function LogList({logs}:{logs:Log[]}) {
  return <div className="table-wrap">
    <table><thead><tr><th>Timestamp</th><th>Severity</th><th>Message / Trace</th><th>HTTP</th><th>Duration</th></tr></thead>
      <tbody>{logs.map((log,index) => <tr key={index}>
        <td className="mono">{log.timestamp}</td>
        <td><span className="badge">{log.severity}</span></td>
        <td className="ev-message">{log.message}{log.traceId && <div className="muted mono">{log.traceId}</div>}</td>
        <td>{log.method} {log.route} {log.statusCode}</td>
        <td>{log.durationMs == null ? '—' : log.durationMs + ' ms'}</td>
      </tr>)}</tbody>
    </table>
  </div>
}

// Date.parse only retains milliseconds. Carry the remaining fractional digits for the waterfall.
function start(span:Span) {
  const fraction = span.startedAt.match(/\.(\d+)Z$/)?.[1] ?? ''
  return Date.parse(span.startedAt) * 1000 + Number(fraction.padEnd(6,'0').slice(3,6))
}

export function TraceWaterfall({trace}:{trace:Trace}) {
  const spans = [...trace.spans].sort((a,b) => start(a) - start(b))
  const first = Math.min(...spans.map(start))
  const duration = Math.max(1, ...spans.map(span => start(span) - first + span.durationMicroseconds))
  const children = new Map<string,Span[]>()
  const roots:Span[] = []
  const ids = new Set(spans.map(span => span.spanId))
  for (const span of spans) {
    const parent = span.parentSpanId
    if (parent && ids.has(parent) && (!span.parentTraceId || span.parentTraceId === trace.traceId)) {
      if (!children.has(parent)) children.set(parent,[])
      children.get(parent)!.push(span)
    } else roots.push(span)
  }
  const rows:{span:Span; depth:number}[] = []
  const seen = new Set<string>()
  function visit(span:Span,depth:number) {
    if (seen.has(span.spanId)) return
    seen.add(span.spanId)
    rows.push({span,depth})
    children.get(span.spanId)?.forEach(child => visit(child,depth + 1))
  }
  roots.forEach(span => visit(span,0))
  spans.forEach(span => visit(span,0)) // retain disconnected cycles
  return <article className="ev-stack ev-separator">
    <div className="ev-row">
      <h3 className="mono">{trace.traceId}</h3>
      <span className="badge">{trace.complete ? 'Complete' : 'Partial'}</span>
      <span>{spans.length} {spans.length === 1 ? 'span' : 'spans'}</span>
    </div>
    <div className="table-wrap">
      <table><thead><tr><th>Service / Operation</th><th>Relative start</th><th>Duration</th></tr></thead>
        <tbody>{rows.map(({span,depth}) => {
          const offset = start(span) - first
          return <tr key={span.spanId}>
            <td style={{paddingLeft:12 + Math.min(depth,10) * 14}}>
              <details>
                <summary>{depth > 0 && '↳ '}{span.service} · {span.operation} {span.error && '· Error'}</summary>
                <div className="mono">Span {span.spanId}</div>
                {span.parentSpanId && <div className="mono">Parent {span.parentSpanId}</div>}
                {span.parentTraceId && span.parentTraceId !== trace.traceId && <div>Parent trace {span.parentTraceId}</div>}
                <time>{span.startedAt}</time>
              </details>
            </td>
            <td>
              <div className="ev-track"><div style={{
                marginLeft: offset * 100 / duration + '%',
                width: span.durationMicroseconds * 100 / duration + '%',
                background:span.error ? 'var(--destructive)' : 'var(--primary)'
              }}/></div>
              <small>+{offset} µs</small>
            </td>
            <td>{span.durationMicroseconds} µs</td>
          </tr>
        })}</tbody>
      </table>
    </div>
  </article>
}
