import { missing } from "./shared.js";

const latest = [{ createdAt: "desc" }, { id: "desc" }];
const stageFields = { state: true, resultId: true, availableAt: true, attempts: true, failureCode: true, claimToken: true };

const failureMessages = new Map(Object.entries({
  context_queue_unavailable: "Collection queue temporarily unavailable.",
  context_dispatch_exhausted: "Collection could not be published within its retry budget.",
  context_delivery_exhausted: "Collection delivery recovery was exhausted.",
  context_unavailable: "Collection ended before evidence was saved.",
  context_attempts_exhausted: "Evidence collection exhausted its attempts.",
  context_permanent_failure: "Evidence collection encountered a permanent failure.",
  processing_version_changed: "The stage requires a different processor version.",
  invalid_stage_input: "The stage input could not be processed.",
  stage_retryable_failure: "The last stage attempt encountered a temporary failure.",
  stage_claim_abandoned: "The previous stage lease expired. Recovery is pending.",
  stage_retries_exhausted: "The stage exhausted its retry budget.",
  stage_internal_error: "The stage encountered an internal failure.",
  invalid_automatic_rca_configuration: "Automatic RCA configuration is invalid.",
  automatic_rca_disabled: "Automatic RCA is disabled.",
  capacity: "Automatic RCA is waiting for capacity.",
  quota: "The RCA request budget or provider quota was reached.",
  rate_limit: "The RCA provider rate limit was reached.",
  authentication: "The RCA provider rejected its credentials.",
  rejected: "The RCA provider rejected the request.",
  server: "The RCA provider reported a server error.",
  timeout: "The RCA provider request timed out.",
  network: "The RCA provider response was interrupted.",
  refusal: "The RCA provider declined to return a report.",
  incomplete: "The RCA provider returned an incomplete report.",
  malformed_response: "The RCA provider returned an unreadable response.",
  provider_failed: "The RCA provider reported a failure.",
  invalid_output: "The RCA report failed validation.",
  reservation_exhausted: "RCA exhausted its reservation attempts.",
  dispatch_expired: "The RCA dispatch lease expired with an uncertain outcome.",
  unknown_provider_error: "The RCA provider outcome could not be confirmed.",
  persistence_unknown: "The RCA result could not be confirmed in storage.",
}));

function failureDetails(code) {
  const failureMessage = failureMessages.get(code);
  return failureMessage ? { failureCode: code, failureMessage } : {};
}

function collectionState(eligible, dispatch, snapshot, now) {
  if (dispatch?.collectionFailureCode) return "FAILED";
  if (dispatch?.collectionFinalizedAt || snapshot?.finalizedAt) {
    return !snapshot || snapshot.status === "FAILED" ? "FAILED" : "COMPLETED";
  }
  if (eligible && dispatch) {
    if (dispatch.collectionLeaseExpiresAt > now) return "PROCESSING";
    if (dispatch.collectionAttempts > 0 || dispatch.collectionRepairAttempts > 0 ||
        dispatch.lastError === "context_queue_unavailable") return "RETRYING";
  }
  if (snapshot && (!eligible || !dispatch)) return "RECORDED";
  return dispatch?.status === "DISPATCHED" ? "QUEUED" : dispatch ? "PENDING" : "NOT_SCHEDULED";
}

function stageView(row, now) {
  const { resultId, availableAt, attempts } = row;
  const expired = row.state === "PROCESSING" && row.claimToken && availableAt && availableAt <= now;
  let failureCode = row.failureCode;
  if (expired) failureCode = "stage_claim_abandoned";
  const retrying = expired || (row.state === "PENDING" &&
    ["stage_retryable_failure", "stage_claim_abandoned"].includes(failureCode));
  return {
    state: retrying ? "RETRYING" : row.state, resultId, availableAt,
    ...(attempts > 0 && { attempts }),
    ...failureDetails(failureCode),
  };
}

export function readPipeline(prisma, incidentId) {
  return prisma.$transaction(async (tx) => {
    const incident = await tx.incident.findUnique({
      where: { id: incidentId },
      select: { pipelineEligible: true },
    });
    if (!incident) missing();
    const dispatch = await tx.outbox.findFirst({
      where: { incidentId },
      orderBy: latest,
      select: {
        collectionId: true, status: true, collectionFinalizedAt: true, collectionFailureCode: true,
          collectionAttempts: true, collectionRepairAttempts: true, collectionLeaseExpiresAt: true,
          leaseExpiresAt: true, claimToken: true, lastError: true,
      },
    });
    const where = dispatch ? { incidentId, collectionId: dispatch.collectionId } : { incidentId };
    const snapshot = await tx.incidentContext.findFirst({
      where,
      orderBy: [{ capturedAt: "desc" }, { id: "desc" }],
      select: { collectionId: true, finalizedAt: true, status: true },
    });
    const collectionId = dispatch?.collectionId ?? snapshot?.collectionId ?? null;
    const stages = {};
    if (incident.pipelineEligible && collectionId) {
      const readStage = (kind, inputId) => tx.incidentPipelineStage.findFirst({
        where: { incidentId, collectionId, kind, ...(inputId && { inputId }) },
        orderBy: latest,
        select: stageFields,
      });
      const analysis = await readStage("ANALYSIS");
      if (analysis) stages.ANALYSIS = analysis;
      if (analysis?.state === "COMPLETED" && analysis.resultId) {
        const retrieval = await readStage("RETRIEVAL", analysis.resultId);
        if (retrieval) stages.RETRIEVAL = retrieval;
        const rca = await readStage("RCA", analysis.resultId);
        if (rca) stages.RCA = rca;
        if (rca?.state === "COMPLETED" && rca.resultId) {
          const recommendation = await readStage("RECOMMENDATION", rca.resultId);
          if (recommendation) stages.RECOMMENDATION = recommendation;
        }
      }
    }
    const now = new Date();
    const state = collectionState(incident.pipelineEligible, dispatch, snapshot, now);
    const retryAt = state === "RETRYING" && !dispatch?.claimToken && dispatch?.leaseExpiresAt;
    const failureCode = state === "FAILED" ? dispatch?.collectionFailureCode
      : state === "RETRYING" && dispatch?.lastError === "context_queue_unavailable" ? dispatch.lastError : null;
    return {
      collectionId,
      context: {
        state,
        outcome: snapshot?.status ?? null,
        finalizedAt: dispatch?.collectionFinalizedAt ?? snapshot?.finalizedAt ?? null,
        ...(dispatch?.collectionAttempts > 0 && { attempts: dispatch.collectionAttempts }),
        ...(retryAt && { availableAt: retryAt }),
        ...failureDetails(failureCode),
      },
      stages: Object.fromEntries(Object.entries(stages).map(([kind, stage]) => [kind, stageView(stage, now)])),
    };
  }, { isolationLevel: "RepeatableRead" });
}
