import { digest } from "../analysis/identity.js";
import { ACTION_CATALOG } from "../remediation/catalog.js";
import { actionFault, EXECUTION_POLICY as policy, requireBinding } from "../remediation/executionPolicy.js";
import { observation, symptomIdentity } from "./verified.js";

export const provider = "transformers.js@4.3.2/mean/q8";
export const model = "Xenova/all-MiniLM-L6-v2@751bff37182d3f1213fa05d7196b954e230abad9";
export const dimensions = 384;

// Version 1 encodes a closed symptom vocabulary, never raw telemetry or remediation instructions.
export const documents = Object.freeze({
  error: "Payment requests fail with HTTP 500 server errors. Checkout failures and elevated 5xx error rate.",
  latency: "Payment requests are slow. Checkout response time increased with high p95 latency and long delays.",
});

export async function localEmbed(text) {
  const runtime = await import("../../local-embeddings/provider.js").catch(() => null);
  if (!runtime || runtime.model !== model || runtime.provider !== provider) {
    throw Object.assign(new Error("Local runtime unavailable"), { code: "MODEL_UNAVAILABLE" });
  }
  return runtime.embed(text);
}

export function vectorLiteral(values) {
  if (!Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite) ||
      !(Math.abs(Math.hypot(...values) - 1) < 0.001)) throw new TypeError("Invalid embedding");
  return JSON.stringify(values);
}

// Recheck the immutable projection against the original, independently recorded measurements.
export function trustedKind(memory) {
  try {
    const { schemaVersion, fingerprintVersion, service, profile, action, catalogVersion, policyVersion,
      symptoms, findings, procedure, recovery, execution, recoveryEvent } = memory;
    requireBinding(execution, profile);
    const kind = actionFault(action);
    const expected = symptomIdentity(kind);
    const { threshold } = expected.symptoms;
    const before = observation(execution.preAction?.payments, threshold, true);
    const after = observation(recoveryEvent.details.recovery, threshold, false);
    if (memory.fingerprint !== expected.fingerprint || digest(symptoms) !== digest(expected.symptoms) ||
        findings.assessment !== "SUPPORTED" || findings.causalStatus !== "UNCONFIRMED" ||
        !findings.sources.includes("metrics") || !findings.sources.some(s => ["logs", "traces"].includes(s)) ||
        procedure.action !== action || procedure.requiresApproval !== true ||
        digest(procedure.validation) !== digest(ACTION_CATALOG[action].validationCriteria) ||
        execution.state !== "APPLIED" || execution.action !== action || recoveryEvent.executionId !== memory.executionId ||
        !execution.approvedBy || execution.approvedBy.toLowerCase() === execution.requestedBy.toLowerCase() ||
        digest(execution.outcome) !== digest(recoveryEvent.details) ||
        recoveryEvent.details.application !== "CONFIRMED" || recoveryEvent.details.faultVerification !== "DISABLED" ||
        recoveryEvent.details.receipt?.lastExecutionId !== memory.executionId ||
        recoveryEvent.details.receipt?.enabled !== false || recovery.application !== "CONFIRMED" ||
        recovery.status !== "SYMPTOM_BELOW_THRESHOLD" || recovery.changedAt !== recoveryEvent.details.receipt.changedAt ||
        !before || !after || after.windowStart < recovery.changedAt + policy.maximumClockSkewMs ||
        digest(before) !== digest(findings.before) || digest(after) !== digest(recovery.after) ||
        memory.contentHash !== digest({ schemaVersion, fingerprintVersion, service, profile, action, catalogVersion,
          policyVersion, symptoms, findings, procedure, recovery })) return null;
    return kind;
  } catch {
    return null;
  }
}

export const origin = {
  execution: true,
  recoveryEvent: { select: { executionId: true, details: true } },
};
