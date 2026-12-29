import { safeRoute, validId } from "../analysis/contracts.js";
import { createEvidenceResolver } from "../analysis/identity.js";
import { ASSESSMENTS } from "../rca/contracts.js";
import { validateStoredResult } from "../rca/prompt.js";
import { readPipeline } from "./pipeline.js";
import { invalid, missing, page, paged, query, safeText } from "./shared.js";

const sources = ["metrics", "logs", "traces"];
const levels = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL", "CRITICAL", "UNKNOWN"];
const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"];
// Free-form text can still contain sensitive payment details after redaction.
// Show only fixed simulator event names, without their arbitrary metadata.
const events = new Set([
  "Request completed", "Request failed", "Readiness state changed",
  "Error fault configuration changed", "Latency fault configuration changed",
  "Artificial latency injected", "Payment request received",
  "Graceful shutdown initiated", "Graceful shutdown failed", "Graceful shutdown completed",
]);
const units = new Map([
  ["request_rate_by_route", "requests_per_second"],
  ["http_5xx_error_rate_by_route", "errors_per_second"],
  ["http_5xx_error_percentage", "percent"],
  ["request_latency_p50_by_route", "seconds"],
  ["request_latency_p95_by_route", "seconds"],
  ["request_latency_p99_by_route", "seconds"],
  ["request_volume_by_route_and_status", "estimated_requests"],
  ["requests_in_progress", "requests"],
  ["prometheus_target_health", "up"],
]);
const list = (value) => Array.isArray(value) ? value : [];
const statusCode = (value) => (typeof value === "string" || Number.isInteger(value)) &&
  /^[1-5]\d\d$/.test(value) ? Number(value) : null;
const time = (value) => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) ? value : null;

// Preserve nanosecond log and microsecond span timestamps even on older rows
// where the collector stored only the integer representation.
function fromNanos(ns) {
  return new Date(Number(ns / 1_000_000n)).toISOString()
    .replace("Z", String(ns % 1_000_000n).padStart(6, "0") + "Z");
}

function logRow(entry) {
  const ns = entry?.timestampNs;
  const timestamp = time(entry?.timestamp) ??
    (typeof ns === "string" && /^\d{1,19}$/.test(ns) ? fromNanos(BigInt(ns)) : null);
  if (!timestamp) return null;
  return {
    timestamp,
    severity: levels.includes(entry.severity) ? entry.severity : "UNKNOWN",
    message: events.has(entry.message) ? entry.message : "Message withheld",
    method: methods.includes(entry.method) ? entry.method : null,
    route: safeRoute(entry.route),
    statusCode: statusCode(entry.statusCode),
    durationMs: Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : null,
    traceId: validId(entry.traceId, 32),
  };
}

function spanRow(span) {
  const micros = span?.startTimeUnixMicroseconds;
  const startedAt = time(span?.startedAt) ?? (Number.isSafeInteger(micros) && micros >= 0
    ? fromNanos(BigInt(micros) * 1000n) : null);
  const spanId = validId(span?.spanId, 16);
  if (!spanId || !startedAt || !Number.isSafeInteger(span.durationMicroseconds) || span.durationMicroseconds < 0) return null;
  const [method, route] = typeof span.operation === "string" && span.operation.length <= 160
    ? span.operation.split(" ", 2) : [];
  const operation = methods.includes(method) ? [method, safeRoute(route)].filter(Boolean).join(" ") : "Other operation";
  return {
    spanId, startedAt, operation, service: span.service === "payment-service" ? span.service : "Unknown service",
    parentSpanId: validId(span.parentSpanId, 16), parentTraceId: validId(span.parentTraceId, 32),
    durationMicroseconds: span.durationMicroseconds, error: span.error === true,
  };
}

function bounded(values, max, quality) {
  if (list(values).length > max) quality.truncated = true;
  return list(values).slice(0, max);
}

function traceRow(trace, quality) {
  const traceId = validId(trace?.traceId, 32);
  if (!traceId) return null;
  const spans = bounded(trace.spans, 100, quality).map(spanRow).filter(Boolean);
  if (!spans.length) return null;
  const complete = trace.completeness?.complete === true && spans.length === trace.spans.length;
  if (!complete) quality.partial = true;
  return { traceId, complete, spans };
}

// Page long series in contiguous chunks. Do not drop undefined points or
// interpolate across gaps. The sample budget applies independently of labels.
const chunkSize = 256;
function metricParts(data, quality) {
  const rows = [];
  for (const query of bounded(data?.queries, 32, quality)) {
    if (!units.has(query?.name)) {
      quality.partial = true;
      continue;
    }
    const series = list(query.series);
    for (const line of series.length ? series : [null]) {
      const samples = list(line?.samples);
      const parts = Math.max(1, Math.ceil(samples.length / chunkSize));
      for (let part = 1; part <= parts; part++) {
        if (rows.length === 2000) {
          quality.truncated = true;
          return rows;
        }
        rows.push({ query, line, samples, part, parts });
      }
    }
  }
  return rows;
}

function metricRow({ query, line, samples, part, parts }, quality) {
  const points = [];
  for (const sample of samples.slice((part - 1) * chunkSize, part * chunkSize)) {
    const timestamp = time(sample?.timestamp);
    if (!timestamp) {
      quality.partial = true;
      continue;
    }
    const value = Number.isFinite(sample.value) && sample.sampleStatus !== "UNDEFINED" ? sample.value : null;
    points.push({ timestamp, value });
  }
  return {
    name: query.name, unit: units.get(query.name),
    route: safeRoute(line?.labels?.route), statusCode: statusCode(line?.labels?.status_code),
    status: query.error ? "FAILED" : points.some((point) => point.value !== null) ? "SUCCESS" : "EMPTY",
    part, parts, samples: points,
  };
}

function sourcePage(snapshot, source, { level, q }, pagination) {
  const data = snapshot[source + "Data"];
  const error = snapshot[source + "Error"];
  let status = snapshot[source + "Status"] ?? "MISSING";
  const field = { metrics: "queries", logs: "entries", traces: "traces" }[source];
  const quality = {
    truncated: data?.truncated === true || data?.completeness?.truncated === true,
    partial: Boolean(error) || data?.complete === false || data?.completeness?.complete === false ||
      list(data?.queries).slice(0, 32).some((query) => query?.error),
  };
  const { skip, take } = pagination;
  let rows;
  if (source === "metrics") rows = metricParts(data, quality);
  if (source === "traces") rows = bounded(data?.traces, 400, quality);
  if (source === "logs") {
    const entries = bounded(data?.entries, 4000, quality);
    const logs = entries.map(logRow).filter(Boolean);
    if (logs.length !== entries.length) quality.partial = true;
    rows = logs.filter((row) => (!level || row.severity === level) &&
      (!q || Object.values(row).join(" ").toLowerCase().includes(q.toLowerCase())));
  }
  let items = rows.slice(skip, skip + take);
  if (source === "metrics") items = items.map((item) => metricRow(item, quality));
  if (source === "traces") {
    const traces = items.map((item) => traceRow(item, quality)).filter(Boolean);
    if (traces.length !== items.length) quality.partial = true;
    items = traces;
  }
  if (error?.code === "collection_pending" || (status === "SUCCESS" && !list(data?.[field]).length)) status = "MISSING";
  else if (status === "SUCCESS" && (quality.partial || quality.truncated)) status = "PARTIAL";
  return { ...paged(items, rows.length, pagination), status, truncated: quality.truncated };
}

const analysisMeta = { id: true, collectionId: true, createdAt: true, processorVersion: true };
const reportMeta = {
  assessmentMode: true, memoryId: true,
  id: true, evidenceAnalysisId: true, createdAt: true, state: true, promptVersion: true, schemaVersion: true,
};
const context = { select: {
  collectionId: true, metricsStatus: true, logsStatus: true, tracesStatus: true,
  metricsData: true, logsData: true, tracesData: true, metricsError: true, logsError: true, tracesError: true,
} };
const analysisDetail = { ...analysisMeta, result: true, context };

function metadata(row) {
  const { id, createdAt, evidenceAnalysisId, state, promptVersion, schemaVersion } = row;
  const { collectionId, processorVersion } = row.evidenceAnalysis ?? row;
  return {
    id, createdAt, collectionId, processorVersion: safeText(processorVersion, 48),
    ...(evidenceAnalysisId && {
      evidenceAnalysisId, state, promptVersion: safeText(promptVersion, 48), schemaVersion: safeText(schemaVersion, 48),
      assessmentMode: row.assessmentMode, memoryId: row.memoryId,
    }),
  };
}

function stale({ context, result }) {
  if (!sources.every((source) => result?.sourceHashes?.[source])) return null;
  try {
    const resolver = createEvidenceResolver(context, result);
    return sources.some((source) => !resolver.matchesSource(source));
  } catch {
    return null; // Cannot verify a legacy or oversized revision.
  }
}

const evidenceId = /^E[1-9]\d{0,2}$/;
function reportResult(row) {
  const { result } = row;
  if (row.state !== "COMPLETED" || !ASSESSMENTS.includes(result?.assessment)) return null;
  const claims = (values) => list(values).slice(0, 6).map((claim) => ({
    statement: safeText(claim?.statement, 800),
    confidence: ["LOW", "MEDIUM"].includes(claim?.confidence) ? claim.confidence : null,
    evidenceIds: list(claim?.evidenceIds).slice(0, 6).filter((id) => typeof id === "string" && evidenceId.test(id)),
  }));
  const notes = (values) => list(values).slice(0, 6).map((value) => safeText(value, 500));
  return {
    assessment: result.assessment, summary: safeText(result.summary, 1200),
    symptoms: claims(result.symptoms), hypotheses: claims(result.hypotheses),
    supportedConclusions: claims(result.supportedConclusions),
    missingEvidence: notes(result.missingEvidence), recommendedInvestigations: notes(result.recommendedInvestigations),
  };
}

function summarize(source, ref, target, snapshot) {
  if (source === "metrics") {
    const query = snapshot.metricsData.queries[ref.split("/")[3]];
    if (!units.has(query.name)) return null;
    const samples = ref.includes("/samples/") ? [target] : list(target.samples);
    const sample = samples.findLast((point) => time(point?.timestamp) && Number.isFinite(point.value));
    return sample && [query.name, safeRoute(target.labels?.route), sample.value, units.get(query.name),
      "at", sample.timestamp, samples.length > 1 ? "(last defined sample)" : null].filter((v) => v != null).join(" ");
  }
  if (source === "logs") {
    const log = logRow(target);
    return log && [log.timestamp, log.severity, log.message, log.method, log.route, log.statusCode].filter(Boolean).join(" ");
  }
  if (ref.includes("/spans/")) {
    const span = spanRow(target);
    return span && `${span.startedAt} ${span.operation} · ${span.durationMicroseconds} µs${span.error ? " · error" : ""}`;
  }
  const trace = traceRow(target, {});
  return trace && `Trace ${trace.traceId} · ${trace.spans.length} spans · ${trace.spans.filter((span) => span.error).length} errors${trace.complete ? "" : " (partial)"}`;
}

function citation(row, id) {
  const unresolved = { id, status: "MISSING", observations: [] };
  const { context, result, aiContext } = row.evidenceAnalysis;
  try {
    if (row.state !== "COMPLETED" || !row.evidenceMap?.[id]) return unresolved;
    validateStoredResult(row.result, row.evidenceMap, aiContext, row.budget?.omittedObservations);
    const resolver = createEvidenceResolver(context, result);
    const observations = [];
    for (const ref of row.evidenceMap[id].refs) {
      const source = ref.slice(1, ref.indexOf("Data/"));
      if (!result.sourceHashes?.[source]) return unresolved;
      if (!resolver.matchesSource(source)) return { ...unresolved, status: "STALE" };
      const summary = summarize(source, ref, resolver.resolve(ref), context);
      if (!summary) return unresolved;
      observations.push({ source, ref, summary });
    }
    return { id, status: "RESOLVED", observations };
  } catch {
    return unresolved;
  }
}

export function registerEvidence(router, prisma) {
  const base = "/incidents/:incidentId";
  router.get(base + "/pipeline", async (req, res) => {
    query(req);
    res.json(await readPipeline(prisma, req.params.incidentId));
  });
  for (const source of sources) {
    router.get(base + "/contexts/:collectionId/" + source, async (req, res) => {
      const pagination = page(req, source === "logs" ? ["level", "q"] : []);
      const { level, q } = req.query;
      if ((level !== undefined && !levels.includes(level)) || q?.length > 80) invalid();
      const { incidentId, collectionId } = req.params;
      const snapshot = await prisma.incidentContext.findFirst({
        where: { incidentId, collectionId },
        select: { [source + "Status"]: true, [source + "Data"]: true, [source + "Error"]: true },
      });
      if (!snapshot) missing();
      res.json(sourcePage(snapshot, source, req.query, pagination));
    });
  }

  const analysisWhere = (incidentId) => ({ context: { incidentId } });
  const reportWhere = (incidentId) => ({ evidenceAnalysis: analysisWhere(incidentId) });
  function versions(path, model, filter, select) {
    router.get(base + path, async (req, res) => {
      const pagination = page(req);
      const { skip, take } = pagination;
      const where = filter(req.params.incidentId);
      const [rows, total] = await prisma.$transaction([
        model.findMany({ where, select, skip, take, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
        model.count({ where }),
      ], { isolationLevel: "RepeatableRead" });
      res.json(paged(rows.map(metadata), total, pagination));
    });
  }
  versions("/analyses", prisma.incidentEvidenceAnalysis, analysisWhere, analysisMeta);
  versions("/reports", prisma.incidentRootCauseAnalysis, reportWhere, {
    ...reportMeta, evidenceAnalysis: { select: analysisMeta },
  });
  router.get(base + "/analyses/:analysisId", async (req, res) => {
    query(req);
    const { analysisId, incidentId } = req.params;
    const row = await prisma.incidentEvidenceAnalysis.findFirst({
      where: { id: analysisId, ...analysisWhere(incidentId) }, select: analysisDetail,
    });
    if (!row) missing();
    const { findings, limitations, omittedFindings } = row.result ?? {};
    res.json({
      ...metadata(row), stale: stale(row),
      findings: list(findings).slice(0, 80).map((item) => ({
        source: sources.includes(item?.source) ? item.source : "unknown", code: safeText(item?.code, 80),
      })),
      limitations: list(limitations).slice(0, 64).map((value) => safeText(value, 100)),
      truncated: list(findings).length > 80 || list(limitations).length > 64 || omittedFindings > 0,
    });
  });

  const reportPath = base + "/reports/:reportId";
  router.get([reportPath, reportPath + "/citations/:evidenceId"], async (req, res) => {
    const { reportId, incidentId, evidenceId: id } = req.params;
    query(req);
    if (id && !evidenceId.test(id)) invalid();
    const row = await prisma.incidentRootCauseAnalysis.findFirst({
      where: { id: reportId, ...reportWhere(incidentId) },
      select: {
        ...reportMeta, result: true, evidenceMap: !!id, budget: !!id,
        evidenceAnalysis: { select: { ...analysisDetail, aiContext: !!id } },
      },
    });
    if (!row) missing();
    if (id) return res.json(citation(row, id));
    res.json({ ...metadata(row), stale: stale(row.evidenceAnalysis), result: reportResult(row) });
  });
}
