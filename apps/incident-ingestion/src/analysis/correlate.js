// Build sorted buckets once. Look at most one neighbor on either side of
// insertion, even when thousands of spans share a route or request ID.
function indexByTime(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) group.sort((a, b) => a.timeMs - b.timeMs);
  return groups;
}

function nearest(group, row, toleranceMs, compatible = () => true) {
  if (!group) return null;
  let low = 0;
  let high = group.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (group[mid].timeMs < row.timeMs) low = mid + 1;
    else high = mid;
  }
  const distance = (other) => Math.abs(other.timeMs - row.timeMs);
  return [group[low - 1], group[low]]
    .filter((other) => other && distance(other) <= toleranceMs && compatible(other))
    .sort((a, b) => distance(a) - distance(b))[0];
}

const routeKey = (row) => row.service && row.route && row.service + ":" + row.route;
const requestKey = (row) => row.service && row.requestId && row.service + ":" + row.requestId;
const sameRoute = (other, row) => !row.route || !other.route || row.route === other.route;

export function correlate({ metrics, logs, traces }, { toleranceMs, maxCorrelations }) {
  const spans = new Map();
  const uniqueSpans = new Map();
  const traceRefs = new Map();
  const requests = indexByTime(traces, requestKey);
  for (const span of traces) {
    traceRefs.set(span.traceId, span.ref.split("/spans/")[0]);
    spans.set(span.traceId + ":" + span.spanId, span);
    uniqueSpans.set(span.spanId, uniqueSpans.has(span.spanId) ? null : span);
  }
  // Reused IDs across traces cannot establish request identity.
  for (const [key, group] of requests) {
    if (group.some((span) => span.traceId !== group[0].traceId)) requests.delete(key);
  }
  const spansByRoute = indexByTime(traces, routeKey);
  const logsByRoute = indexByTime(logs, routeKey);
  const direct = [];
  const scoped = [];
  const temporal = [];
  function associate(row, match) {
    if (!match) return;
    temporal.push({
      kind: "heuristic", reason: "same_service_route_near_time", route: row.route,
      deltaMs: Math.abs(match.timeMs - row.timeMs), refs: [row.ref, match.ref],
    });
  }
  for (const log of logs) {
    if (log.traceId) {
      const span = spans.get(log.traceId + ":" + log.spanId);
      const traceRef = traceRefs.get(log.traceId);
      if (traceRef) direct.push({
        kind: "direct", reason: span ? "trace_and_span_id" : "trace_id",
        refs: [log.ref, span?.ref ?? traceRef],
      });
      // Never join conflicting trace IDs on a weaker key.
      continue;
    }
    if (log.spanId) {
      const span = uniqueSpans.get(log.spanId);
      if (span && span.service === log.service && sameRoute(span, log) &&
          Math.abs(span.timeMs - log.timeMs) <= toleranceMs) {
        scoped.push({
          kind: "direct", reason: "unique_span_id_same_service_near_time",
          deltaMs: Math.abs(span.timeMs - log.timeMs), refs: [log.ref, span.ref],
        });
      }
      continue;
    }
    const compatible = (span) => sameRoute(span, log);
    const match = nearest(requests.get(requestKey(log)), log, toleranceMs, compatible);
    if (match) {
      scoped.push({
        kind: "direct", reason: "request_id_same_service_near_time",
        deltaMs: Math.abs(match.timeMs - log.timeMs), refs: [log.ref, match.ref],
      });
    } else {
      associate(log, nearest(spansByRoute.get(routeKey(log)), log, toleranceMs,
        (span) => compatible(span) && (!log.requestId || !span.requestId || span.requestId === log.requestId)));
    }
  }
  for (const metric of metrics) {
    associate(metric, nearest(logsByRoute.get(routeKey(metric)), metric, toleranceMs));
    associate(metric, nearest(spansByRoute.get(routeKey(metric)), metric, toleranceMs));
  }
  direct.sort((a, b) => Number(a.reason === "trace_id") - Number(b.reason === "trace_id"));
  scoped.sort((a, b) => Number(a.reason.startsWith("request")) - Number(b.reason.startsWith("request")));
  temporal.sort((a, b) => a.deltaMs - b.deltaMs);
  const ranked = [...direct, ...scoped, ...temporal];
  const factsByRef = new Map();
  for (const [source, rows] of Object.entries({ metrics, logs, traces })) {
    for (const row of rows) {
      if (row.facts) factsByRef.set(row.ref, { [source]: row.facts });
    }
  }
  return {
    correlations: ranked.slice(0, maxCorrelations).map((match) => ({
      ...match, facts: Object.assign({}, ...match.refs.map((ref) => factsByRef.get(ref))),
    })),
    omittedCorrelations: Math.max(0, ranked.length - maxCorrelations),
  };
}
