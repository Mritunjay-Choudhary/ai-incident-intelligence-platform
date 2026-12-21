import assert from "node:assert/strict";
import test from "node:test";
import { buildPrompt, validateResult } from "../../apps/incident-ingestion/src/rca/prompt.js";
import { processEvidence } from "../../apps/incident-ingestion/src/analysis/process.js";
import { rcaSnapshot } from "../../apps/incident-ingestion/fixtures/rca.js";
import { mockResult } from "./mock-result.mjs";

test("the acceptance mock satisfies the existing RCA contract for observed and unavailable evidence", () => {
  for (const scenario of ["http-errors", "healthy", "missing"]) {
    const prompt = buildPrompt(processEvidence(rcaSnapshot(scenario)).aiContext);
    const response = mockResult(prompt.input);
    assert.deepEqual(validateResult(response, prompt), response);
  }
});

test("the mock cites the timestamp and full range of a window estimate", () => {
  const prompt = {
    input: JSON.stringify({
      service: "payment-service", coverage: {},
      windowStart: "2026-12-21T12:00:00.000Z", windowEnd: "2026-12-21T12:05:00.000Z",
      observations: [{ id: "E1", scope: "window_estimate", observedAt: "2026-12-21T12:04:00.000Z" }],
    }),
    evidenceMap: { E1: {} },
  };
  const response = mockResult(prompt.input);
  assert.deepEqual(validateResult(response, prompt), response);
});
