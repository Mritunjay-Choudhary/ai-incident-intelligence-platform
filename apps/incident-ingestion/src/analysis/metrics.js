import { analyzerResult, safeRoute } from "./contracts.js";

// Units apply to PromQL results. The collector has already evaluated rate(),
// histogram_quantile() or increase() where appropriate.
const queries = new Map([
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

function stats() {
  return {
    validCount: 0, min: null, max: null, mean: null, latest: null,
    peakAt: null, minAt: null, latestAt: null, peakRef: null, minRef: null,
  };
}

function record(group, { value, timestamp }, ref) {
  group.validCount++;
  // Online mean avoids overflowing the sum of large finite values.
  group.mean = group.mean === null ? value : group.mean + (value - group.mean) / group.validCount;
  if (group.min === null || value < group.min || (value === group.min && timestamp < group.minAt)) {
    group.min = value;
    group.minAt = timestamp;
    group.minRef = ref;
  }
  if (group.max === null || value > group.max || (value === group.max && timestamp < group.peakAt)) {
    group.max = value;
    group.peakAt = timestamp;
    group.peakRef = ref;
  }
  if (!group.latestAt || timestamp > group.latestAt) {
    group.latest = value;
    group.latestAt = timestamp;
  }
}

function compare(series, config, limitations) {
  const { baseline, incident } = series;
  if (!baseline.validCount) limitations.add("missing_baseline");
  if (!incident.validCount) limitations.add("missing_incident_samples");
  if (Math.min(baseline.validCount, incident.validCount) < config.minPeriodSamples) {
    limitations.add("insufficient_period_samples");
    return null;
  }
  const absolute = incident.mean - baseline.mean;
  const ratio = baseline.mean > 0 ? absolute / baseline.mean : null;
  if (baseline.mean === 0) limitations.add("zero_baseline_no_ratio");
  if (ratio !== null && !Number.isFinite(ratio)) limitations.add("ratio_out_of_range");
  return { absolute, relativeRatio: Number.isFinite(ratio) ? ratio : null };
}

function finding(series, config) {
  const { query, unit, route, ref, baseline, incident, change, overall } = series;
  if (unit === "up" && overall.latest === 0) {
    return {
      code: "target_down", priority: 100, refs: [overall.peakRef],
      facts: { query, unit, latest: 0 },
    };
  }
  if (!change) return null;
  const { absolute, relativeRatio } = change;
  const facts = { query, unit, baselineMean: baseline.mean, incidentMean: incident.mean, ...change };
  // A rolling quantile's peak can be brief. Compare it to the pre-onset
  // peak of that same series without reconstructing a period percentile.
  const peakIncrease = incident.max - baseline.max;
  const refs = [ref, incident.peakRef];
  if (unit === "seconds" && peakIncrease >= config.latencyIncreaseSeconds) {
    return {
      code: "latency_spike", priority: 75, refs, route,
      facts: { ...facts, baselinePeak: baseline.max, incidentPeak: incident.max,
        peakIncrease, thresholdSeconds: config.latencyIncreaseSeconds },
    };
  }
  if (unit === "percent" && absolute >= config.errorPercentagePoints) {
    return { code: "error_percentage_increase", priority: 85, refs,
      facts: { ...facts, thresholdPercentagePoints: config.errorPercentagePoints } };
  }
  if (unit === "errors_per_second" && absolute >= config.errorRateIncrease) {
    return { code: "error_rate_increase", priority: 90, refs, route,
      facts: { ...facts, thresholdErrorsPerSecond: config.errorRateIncrease } };
  }
  if (unit === "requests_per_second" && relativeRatio !== null &&
      Math.abs(relativeRatio) >= config.trafficChangeRatio) {
    return {
      code: relativeRatio < 0 ? "traffic_drop" : "traffic_increase", priority: 55,
      refs: relativeRatio < 0 ? [ref, incident.minRef] : refs, route,
      facts: { ...facts, thresholdRatio: config.trafficChangeRatio },
    };
  }
  return null;
}

function readSeries(raw, series, input, result, limits) {
  const { status, startMs, endMs, onsetMs, config } = input;
  const { quality, summary } = result;
  const count = Math.min(raw.samples.length, config.maxSamples - summary.inspectedSamples);
  summary.inspectedSamples += count;
  const seen = new Set();
  if (count < raw.samples.length) quality.truncated = true;
  for (let i = 0; i < count; i++) {
    const sample = raw.samples[i];
    const timestamp = sample?.timestamp;
    const time = typeof timestamp === "string" && timestamp.length === 24 ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString() !== timestamp) {
      quality.malformed++;
      continue;
    }
    if (time < startMs || time > endMs) {
      quality.outsideWindow++;
      continue;
    }
    if (sample.sampleStatus === "UNDEFINED" && sample.value === null) {
      quality.undefinedSamples++;
      series.undefinedSamples++;
      continue;
    }
    const { value } = sample;
    if (status !== "SUCCESS" || sample.sampleStatus != null || !Number.isFinite(value) || value < 0 ||
        (series.unit === "up" && value !== 0 && value !== 1) || (series.unit === "percent" && value > 100)) {
      quality.malformed++;
      continue;
    }
    if (seen.has(time)) {
      quality.duplicates++;
      continue;
    }
    seen.add(time);
    const ref = `${series.ref}/samples/${i}`;
    record(series.overall, sample, ref);
    summary.validSamples++;
    if (series.baseline && Number.isFinite(onsetMs)) {
      if (time < onsetMs) record(series.baseline, sample, ref);
      else if (time <= (input.incidentEndMs ?? endMs)) record(series.incident, sample, ref);
    }
  }
  if (series.baseline) {
    limits.add("rolling_5m_windows_may_overlap_onset");
    if (series.unit === "seconds") limits.add("quantile_samples_not_period_percentiles");
    if (!Number.isFinite(onsetMs)) limits.add("unknown_incident_onset");
    else if (count === raw.samples.length) series.change = compare(series, config, limits);
  }
}

export function analyzeMetrics(input) {
  const { status, data, config, service } = input;
  const result = analyzerResult();
  const { quality, summary } = result;
  Object.assign(quality, { undefinedSamples: 0, outsideWindow: 0, failedQueries: 0 });
  Object.assign(summary, { series: [], affectedRoutes: [], inspectedSamples: 0, validSamples: 0, undefinedSamples: 0 });
  if (!Array.isArray(data?.queries)) {
    if (status === "SUCCESS") quality.malformed++;
    return result;
  }
  const limits = new Set();
  const affected = new Set();
  let inspectedSeries = 0;
  quality.truncated = data.truncated === true || data.queries.length > config.maxQueries;
  for (const [q, query] of data.queries.slice(0, config.maxQueries).entries()) {
    const unit = queries.get(query?.name);
    const instant = ["estimated_requests", "requests", "up"].includes(unit);
    if (query?.error) {
      quality.failedQueries++;
      continue;
    }
    if (!unit || query.resultType !== (instant ? "vector" : "matrix") || !Array.isArray(query.series)) {
      quality.malformed++;
      continue;
    }
    if (status !== "SUCCESS" && status !== "EMPTY") continue;
    quality.truncated ||= query.truncated === true || query.series.length > config.maxSeries - inspectedSeries;
    for (const [s, raw] of query.series.slice(0, config.maxSeries - inspectedSeries).entries()) {
      inspectedSeries++;
      if (!Array.isArray(raw?.samples) || (instant && raw.samples.length !== 1) ||
          !raw.labels || typeof raw.labels !== "object" || Array.isArray(raw.labels)) {
        quality.malformed++;
        continue;
      }
      const route = query.name.includes("_by_route") ? safeRoute(raw.labels.route) : null;
      const code = raw.labels.status_code;
      const series = {
        ref: `/metricsData/queries/${q}/series/${s}`, query: query.name, unit, route,
        statusCode: unit === "estimated_requests" && typeof code === "string" && /^[1-5]\d\d$/.test(code)
          ? Number(code) : null,
        overall: stats(), baseline: instant ? null : stats(), incident: instant ? null : stats(),
        undefinedSamples: 0, change: null,
      };
      readSeries(raw, series, input, result, limits);
      summary.series.push(series);
      const signal = finding(series, config);
      if (signal) {
        result.findings.push(signal);
        if (route) affected.add(route);
      }
      if (route && series.incident?.peakRef) {
        const drop = signal?.code === "traffic_drop";
        const ref = drop ? series.incident.minRef : series.incident.peakRef;
        const timeMs = Date.parse(drop ? series.incident.minAt : series.incident.peakAt);
        result.observations.push({ ref, timeMs, service, route, facts: {
          query: series.query, unit, route, value: drop ? series.incident.min : series.incident.max,
        } });
      }
    }
  }
  if (quality.failedQueries) limits.add("metric_query_failures");
  if (quality.truncated) limits.add("metric_data_truncated");
  if (quality.undefinedSamples) limits.add("undefined_samples_excluded");
  summary.undefinedSamples = quality.undefinedSamples;
  summary.affectedRoutes = [...affected].sort();
  result.limitations = [...limits];
  return result;
}
