import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { processCollection } from "../src/analysis/persistence.js";
import { runEmbeddingBatch } from "../src/memory/embeddings.js";
import { retrieveMemory } from "../src/memory/retrieval.js";
import { documents, localEmbed } from "../src/memory/space.js";
import { POLICY_VERSION } from "../src/remediation/catalog.js";
import { memoryCases } from "./memoryCases.js";
import { rcaSnapshot } from "./rca.js";

const enabled = { enabled: true };
const missing = async () => { throw Object.assign(new Error(), { code: "MODEL_UNAVAILABLE" }); };
const unit = index => Array.from({ length: 384 }, (_, i) => Number(i === index));
const embed = async text => unit(text.includes("5xx") ? 0 : 1);
const mock = { ...enabled, embed };
const invalidate = (db, memory) => db.incidentMemoryInvalidation.create({
  data: { memoryId: memory.id, reason: "OBSOLETE", operator: "fixture" },
});

async function queryFixture(db, input, weak = false) {
  const { incident, ...snapshot } = typeof input === "string" ? rcaSnapshot(input) : input;
  incident.id = snapshot.incidentId = randomUUID();
  snapshot.collectionId = randomUUID();
  if (weak) {
    snapshot.metricsData.queries = [];
    snapshot.metricsStatus = "EMPTY";
  }
  await db.incident.create({ data: { ...incident, title: "Synthetic payment signal" } });
  await db.alert.create({ data: {
    fingerprint: randomUUID(), alertName: "Synthetic", currentStatus: "FIRING", startsAt: incident.startedAt,
    incidents: { create: { incidentId: incident.id } },
  } });
  await db.incidentContext.create({ data: snapshot });
  const analysis = await processCollection(db, snapshot.collectionId);
  return (options = {}) => retrieveMemory(db, analysis.id, {
    ...enabled, clock: () => Date.parse(snapshot.windowEnd) + 100_000, ...options,
  });
}

export async function exerciseJobs(db, capture) {
  assert.equal((await runEmbeddingBatch(null)).status, "DISABLED");
  assert.equal((await runEmbeddingBatch(null, enabled)).status, "DATABASE_UNAVAILABLE");
  const memory = await capture("latency");
  const key = { memoryId: memory.id, version: 1 };
  const job = () => db.incidentMemoryEmbedding.findFirst({ where: key });
  const due = () => db.incidentMemoryEmbedding.updateMany({ where: key, data: { availableAt: new Date(0) } });
  assert.equal((await runEmbeddingBatch(db, { ...enabled, embed: missing })).status, "MODEL_UNAVAILABLE");
  assert.equal((await job()).attempts, 0);
  await due();
  assert.equal((await runEmbeddingBatch(db, { ...enabled, embed: async () => [NaN] })).failed, 1);
  assert.equal((await job()).state, "PENDING");
  assert.equal((await runEmbeddingBatch(db, mock)).claimed, 0);
  await due();
  const interrupted = { incidentMemoryEmbedding: db.incidentMemoryEmbedding, $executeRaw: async () => { throw new Error(); } };
  assert.equal((await runEmbeddingBatch(interrupted, mock)).status, "DATABASE_UNAVAILABLE");
  assert.equal((await job()).state, "PROCESSING");
  await db.incidentMemoryEmbedding.updateMany({ where: key, data: { leaseExpiresAt: new Date(0) } });
  const races = await Promise.all([runEmbeddingBatch(db, mock), runEmbeddingBatch(db, mock)]);
  assert.equal(races.reduce((sum, batch) => sum + batch.ready, 0), 1);
  assert.equal((await job()).attempts, 3);
  assert.equal((await job()).dimensions, 384);
  await invalidate(db, memory);

  const revoked = await capture("http-errors");
  const revokedBatch = await runEmbeddingBatch(db, { ...enabled, embed: async () => {
    await invalidate(db, revoked);
    return unit(0);
  } });
  assert.equal(revokedBatch.ready, 0);
  const late = await capture("latency");
  const stale = await runEmbeddingBatch(db, { ...enabled, embed: async () => {
    await db.incidentMemoryEmbedding.updateMany({ where: { memoryId: late.id }, data: { leaseExpiresAt: new Date(0) } });
    assert.equal((await runEmbeddingBatch(db, mock)).ready, 1);
    return unit(0);
  } });
  assert.equal(stale.ready, 0);
  await invalidate(db, late);

  const broken = await capture("latency");
  const where = { memoryId: broken.id };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await db.incidentMemoryEmbedding.updateMany({ where, data: { availableAt: new Date(0) } });
    const result = await runEmbeddingBatch(db, { ...enabled, embed: async () => unit(-1) });
    assert.equal(result.failed, 1);
  }
  const terminal = await db.incidentMemoryEmbedding.findFirst({ where });
  assert.equal(terminal.state, "FAILED");
  assert.equal(terminal.failureCode, "EMBEDDING_FAILED");
  assert.equal((await runEmbeddingBatch(db, mock)).claimed, 0);
  await invalidate(db, broken);
}

export async function exerciseRetrieval(db, capture) {
  const query = await queryFixture(db, "http-errors");
  const weak = await queryFixture(db, "http-errors", true);
  assert.equal((await retrieveMemory(null, randomUUID())).reason, "DISABLED");
  assert.equal((await retrieveMemory(null, randomUUID(), enabled)).reason, "DATABASE_UNAVAILABLE");
  assert.equal((await query({ topK: 11 })).reason, "INVALID_QUERY");
  assert.equal((await query()).classification, "NO_MATCH");
  const a = await capture("http-errors");
  const b = await capture("http-errors");
  const other = await capture("latency");
  const pending = await query(mock);
  assert.equal(pending.classification, "EXACT_MATCH");
  assert.equal(pending.matches[0].cosine, null);
  assert.ok(pending.matches[0].lexical > 0);
  assert.equal((await runEmbeddingBatch(db, mock)).ready, 3);
  const ordered = [a.id, b.id].sort();
  const first = await query(mock);
  assert.deepEqual(first.matches.map(m => m.memoryId), ordered);
  assert.deepEqual((await query(mock)).matches, first.matches);
  assert.equal(first.matches[0].cosine, 1);
  assert.equal(first.matches[0].reuseEligible, true);
  const limited = await query({ ...mock, topK: 1 });
  assert.equal(limited.matches.length, 1);
  const audit = await db.incidentMemorySearch.findUniqueOrThrow({ where: { requestId: limited.requestId } });
  assert.ok(audit.candidates.some(row => row.rejection === "OUTSIDE_TOP_K"));
  assert.ok(audit.candidates.some(row => row.rejection === "CONFLICTING_SYMPTOM"));
  assert.equal(await db.incidentMemoryRetrieval.count({ where: { requestId: limited.requestId } }), 1);
  const semantic = await weak({ description: "Unexpected breakdowns", embed: async () => unit(0) });
  assert.equal(semantic.classification, "SIMILAR_MATCH");
  assert.equal(semantic.matches[0].reuseEligible, false);
  assert.equal((await weak({ ...mock, description: documents.latency })).classification, "NO_MATCH");
  assert.equal((await query({ embed: missing })).vectorStatus, "MODEL_UNAVAILABLE");
  assert.equal((await query({ embed: async () => [] })).vectorStatus, "EMBEDDING_FAILED");
  assert.equal((await query({ ...mock, profile: "compose" })).classification, "NO_MATCH");
  assert.equal((await query({ ...mock, clock: () => Date.UTC(2030, 0) })).reason, "INELIGIBLE_INCIDENT");
  const conflict = await queryFixture(db, "contradictory");
  assert.equal((await conflict(mock)).reason, "CONFLICTING_EVIDENCE");
  // An obsolete plan must not consume the only available rank.
  const firstMemory = ordered[0] === a.id ? a : b;
  const plan = await db.incidentRemediationPlan.update({
    where: { id: firstMemory.planId }, data: { policyVersion: "obsolete" },
  });
  const compatible = await query({ ...mock, topK: 1 });
  assert.equal(compatible.matches[0].memoryId, ordered[1]);
  const audited = await db.incidentMemorySearch.findUniqueOrThrow({ where: { requestId: compatible.requestId } });
  assert.ok(audited.candidates.some(c => c.id === firstMemory.id && c.rejection === "INCOMPATIBLE_ORIGIN"));
  await db.incidentRemediationPlan.update({ where: { id: plan.id }, data: { policyVersion: POLICY_VERSION } });
  const revoked = await query({ embed: async () => {
    await invalidate(db, a);
    return unit(0);
  } });
  assert.deepEqual(revoked.matches.map(m => m.memoryId), [b.id]);
  await db.incidentMemoryEmbedding.updateMany({ where: { memoryId: b.id }, data: { model: "wrong-revision" } });
  const rejected = await query(mock);
  assert.equal(rejected.classification, "NO_MATCH");
  const trace = await db.incidentMemorySearch.findUniqueOrThrow({ where: { requestId: rejected.requestId } });
  assert.ok(trace.candidates.some(c => c.id === a.id && c.rejection === "INVALIDATED"));
  assert.ok(trace.candidates.some(c => c.id === b.id && c.rejection === "INCOMPATIBLE_EMBEDDING"));
  await invalidate(db, b);
  await invalidate(db, other);
}

function latency(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const percentile = p => Math.round(sorted[Math.ceil(p * times.length) - 1] * 10) / 10;
  return { n: times.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

async function evaluateIndependentCases(db, corpus) {
  const groups = {};
  const misses = [];
  const times = [], vectorTimes = [], abstentionTimes = [];
  let unsafe = 0, exact = 0, abstained = 0, expectedAbstentions = 0, correctAbstentions = 0;
  const cases = memoryCases();
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  for (const { id, group, snapshot, description, expected, kind } of cases) {
    const query = await queryFixture(db, snapshot);
    const start = performance.now();
    const result = await query({ description, topK: 1 });
    const elapsed = performance.now() - start;
    times.push(elapsed);
    assert.ok(result.requestId, id);
    assert.ok(["READY", "NOT_REQUESTED"].includes(result.vectorStatus), id);
    (result.vectorStatus === "READY" ? vectorTimes : abstentionTimes).push(elapsed);
    const top = result.matches[0];
    const match = result.classification === expected && top?.memoryId === corpus[kind]?.id;
    const counts = groups[group] ??= { total: 0, correct: 0 };
    counts.total++;
    if (match) counts.correct++;
    else misses.push({ id, expected, actual: result.classification });
    if (expected === "NO_MATCH") expectedAbstentions++;
    if (result.classification === "NO_MATCH") {
      abstained++;
      if (expected === "NO_MATCH") correctAbstentions++;
    }
    if (result.classification === "EXACT_MATCH" || top?.reuseEligible) {
      exact++;
      if (!match || expected !== "EXACT_MATCH") unsafe++;
    }
    if (group === "paraphrase") {
      assert.equal(result.vectorStatus, "READY");
      const audit = await db.incidentMemorySearch.findUniqueOrThrow({ where: { requestId: result.requestId } });
      const candidate = audit.candidates.find(c => c.id === corpus[kind].id);
      assert.equal(candidate.fingerprint, false);
      assert.ok(Number.isFinite(candidate.cosine));
    }
  }
  console.log("Independent evaluation", JSON.stringify({
    groups, misses, unsafe, exact, abstained, expectedAbstentions, correctAbstentions,
    retrieval: latency(times), vector: latency(vectorTimes), withoutInference: latency(abstentionTimes),
  }));
  assert.equal(unsafe, 0);
  assert.equal(correctAbstentions, expectedAbstentions);
  for (const group of ["positive", "negative", "ambiguous", "paraphrase"]) {
    assert.equal(groups[group].correct, groups[group].total, group);
  }
}

export async function evaluateMemory(db, capture) {
  const empty = await queryFixture(db, "latency");
  assert.equal((await empty()).reason, "EMPTY_MEMORY");
  const errors = await capture("http-errors");
  const latency = await capture("latency");
  const inferenceMs = [];
  const batchStart = performance.now();
  const batch = await runEmbeddingBatch(db, { ...enabled, embed: async text => {
    const start = performance.now();
    const vector = await localEmbed(text);
    inferenceMs.push(Math.round((performance.now() - start) * 10) / 10);
    return vector;
  } });
  console.log("Corpus embedding", JSON.stringify({ inferenceMs, batchMs: Math.round(performance.now() - batchStart) }));
  assert.equal(batch.ready, 2, JSON.stringify(batch));
  const cases = [
    [errors, "Customers can't complete purchases because the server keeps failing"],
    [errors, "Checkout returns internal errors and transactions fail"],
    [latency, "The payment page takes forever to respond"],
    [latency, "Customers wait a long time for card transactions"],
    [errors, "Purchases are failing with HTTP 503"],
    [latency, "Shoppers experience a long pause during checkout"],
    [errors, "The backend is rejecting transactions"],
    [latency, "Customers see a delay when they pay"],
  ];
  const weakError = await queryFixture(db, "http-errors", true);
  const weakLatency = await queryFixture(db, "latency", true);
  let hits = 0, cosineWins = 0, vectorOnly = 0;
  for (const [expected, description] of cases) {
    const query = expected === errors ? weakError : weakLatency;
    const result = await query({ description });
    assert.equal(result.vectorStatus, "READY");
    const trace = await db.incidentMemorySearch.findUniqueOrThrow({ where: { requestId: result.requestId } });
    const positive = trace.candidates.find(c => c.id === expected.id);
    const negative = trace.candidates.find(c => c.id !== expected.id);
    assert.equal(positive.fingerprint, false);
    assert.ok(Number.isFinite(positive.cosine) && Number.isFinite(negative.cosine));
    if (positive.cosine > negative.cosine) cosineWins++;
    if (result.matches[0]?.memoryId === expected.id) hits++;
    if (positive.lexical < 0.15 && result.matches[0]?.memoryId === expected.id) vectorOnly++;
    assert.ok(result.matches.every(m => !m.reuseEligible));
  }
  const negatives = [
    [weakError, documents.latency], [weakLatency, documents.error],
    [await queryFixture(db, "healthy"), documents.error],
    [await queryFixture(db, "contradictory"), documents.error],
  ];
  let abstained = 0;
  for (const [query, description] of negatives) {
    const result = await query({ description });
    if (result.classification === "NO_MATCH" && result.requestId) abstained++;
  }
  for (const [name, expected] of [["latency", latency], ["http-errors", errors]]) {
    const query = await queryFixture(db, name);
    const result = await query();
    assert.equal(result.classification, "EXACT_MATCH");
    assert.equal(result.matches[0].memoryId, expected.id);
  }
  console.log({ hits, cosineWins, vectorOnly, paraphrases: cases.length, abstained, negatives: negatives.length });
  assert.equal(cosineWins, cases.length);
  assert.ok(vectorOnly > 0);
  assert.equal(abstained, negatives.length);
  assert.equal(hits, cases.length);
  await evaluateIndependentCases(db, { error: errors, latency });
  await invalidate(db, errors);
  await invalidate(db, latency);
}
