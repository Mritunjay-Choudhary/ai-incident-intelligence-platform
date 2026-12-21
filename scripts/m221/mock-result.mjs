export function mockResult(input) {
  const { observations, service, windowStart, windowEnd } = JSON.parse(input);
  const observation = observations[0];
  const measurement = observation?.facts?.scope ? observation.facts : observation;
  let statement = "A payment observation was recorded.";
  if (["point", "window_estimate"].includes(measurement?.scope)) {
    statement = measurement.observedAt
      ? "A payment observation was recorded at " + measurement.observedAt
      : "A single observation was recorded with timestamp unavailable";
    if (measurement.scope === "window_estimate") statement += ` for the window ${windowStart} to ${windowEnd}`;
  }
  return {
    assessment: observation ? "OBSERVATIONS" : "INSUFFICIENT",
    summary: observation ? "The sampled payment evidence includes a recorded observation." : "No observations are available.",
    symptoms: observation ? [{ statement, evidenceIds: [observation.id] }] : [],
    hypotheses: [], supportedConclusions: [],
    affectedServices: observation && service ? [service] : [],
    missingEvidence: observation ? [] : ["Telemetry observations are missing."],
    recommendedInvestigations: ["Review the available payment telemetry around incident onset."],
  };
}
