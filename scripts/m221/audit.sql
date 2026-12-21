\set ON_ERROR_STOP on
\pset pager off
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

DO $guard$
BEGIN
  IF current_database() <> 'm221_pipeline' THEN
    RAISE EXCEPTION 'Expected the disposable m221_pipeline database';
  END IF;
END
$guard$;

\echo === Incidents, deliveries and finalized evidence ===
SELECT i.id AS incident_id, i.title, i.status, i."pipelineEligible" AS eligible,
       o."collectionId" AS collection_id, o.status AS dispatch, o."attemptCount" AS dispatch_attempts,
       c.status AS context, c."metricsStatus" AS metrics, c."logsStatus" AS logs, c."tracesStatus" AS traces,
       c."finalizedAt" AS finalized_utc, o."collectionFailureCode" AS collection_failure,
       round(extract(epoch FROM (c."finalizedAt" - o."createdAt"))::numeric, 2) AS seconds_to_context
FROM "Incident" AS i
LEFT JOIN "Outbox" AS o ON o."incidentId" = i.id
LEFT JOIN "IncidentContext" AS c USING ("collectionId")
ORDER BY i.title, o."createdAt";

SELECT al."alertName" AS alert, ia."incidentId" AS incident_id, al.id AS alert_id, al."currentStatus",
       count(*) FILTER (WHERE event.status = 'FIRING') AS firing_events,
       count(*) FILTER (WHERE event.status = 'RESOLVED') AS resolved_events
FROM "IncidentAlert" AS ia
JOIN "Alert" AS al ON al.id = ia."alertId"
LEFT JOIN "AlertEvent" AS event ON event."alertId" = al.id
GROUP BY al.id, ia."incidentId"
ORDER BY al."alertName", ia."incidentId", al.id;

\echo === Persisted stages, evidence limitations and results ===
SELECT i.title, s.kind, s.state, s."failureCode" AS code, s."availableAt" AS available_utc,
       s.id AS stage_id, s."inputId" AS input_id, s."resultId" AS result_id, s.attempts AS stage_claims,
       round(extract(epoch FROM (s."updatedAt" - s."createdAt"))::numeric, 2) AS stage_elapsed_seconds,
       analysis."processorVersion" AS processor,
       jsonb_array_length(analysis."aiContext"->'limitations') AS evidence_limitations,
       rca.state AS rca_state, rca.automatic, rca.attempts AS provider_reported_attempts,
       rca.result->>'assessment' AS rca_assessment,
       plan."engineVersion" AS recommendation_engine, plan."executionAllowed" AS plan_execution_allowed
FROM "IncidentPipelineStage" AS s
JOIN "Incident" AS i ON i.id = s."incidentId"
LEFT JOIN "IncidentEvidenceAnalysis" AS analysis ON s.kind = 'ANALYSIS' AND analysis.id = s."resultId"
LEFT JOIN "IncidentRootCauseAnalysis" AS rca ON s.kind = 'RCA' AND rca.id = s."resultId"
LEFT JOIN "IncidentRemediationPlan" AS plan ON s.kind = 'RECOMMENDATION' AND plan.id = s."resultId"
ORDER BY i.title, s.kind, s."createdAt";

\echo === Stage inserts, same-transaction predecessor IDs and transitions ===
SELECT i.title, t.kind, t.operation, t.state, t.failure_code, t.observed_at AT TIME ZONE 'UTC' AS observed_utc,
       t.transaction_id, t.predecessor_result_transaction, t.predecessor_stage_transaction,
       CASE WHEN t.operation = 'INSERT'
         THEN t.transaction_id = t.predecessor_result_transaction
           AND t.transaction_id = t.predecessor_stage_transaction
       END AS same_transaction
FROM m221_audit.stage_transitions AS t
JOIN "IncidentPipelineStage" AS s ON s.id = t.stage_id
JOIN "Incident" AS i ON i.id = s."incidentId"
ORDER BY t.observed_at, t.stage_id;

\echo === Automatic RCA admissions, active capacity and durable request cost ===
SELECT i.title, a.rca_id, a.evidence_analysis_id, a.observed_at AT TIME ZONE 'UTC' AS admitted_utc,
       a.transaction_id, a.active_slots, a.reserved_attempts, changes.day, changes.added_attempts,
       a.reserved_attempts = changes.added_attempts AS reserved_atomically
FROM m221_audit.admissions AS a
JOIN "IncidentEvidenceAnalysis" AS analysis ON analysis.id = a.evidence_analysis_id
JOIN "IncidentContext" AS context USING ("collectionId")
JOIN "Incident" AS i ON i.id = context."incidentId"
LEFT JOIN m221_audit.budget_changes AS changes USING (transaction_id)
ORDER BY a.observed_at, a.rca_id;

SELECT budget.day, budget.used, sum(changes.added_attempts) AS observed_reserved_attempts
FROM "RcaRequestBudget" AS budget
LEFT JOIN m221_audit.budget_changes AS changes USING (day)
GROUP BY budget.day, budget.used
ORDER BY budget.day;

\echo === Historical artifacts, duplicate identities and remediation activity ===
SELECT (SELECT count(*) FROM m221_audit.historical_baseline) AS historical_artifacts_before,
       (SELECT count(*) FROM m221_audit.historical_artifacts) AS historical_artifacts_after,
       (SELECT count(*) FROM "IncidentPipelineStage" AS s JOIN "Incident" AS i ON i.id = s."incidentId"
        WHERE NOT i."pipelineEligible") AS historical_pipeline_jobs,
       (SELECT count(*) FROM (
          SELECT "collectionId", kind, "inputId", version, configuration
          FROM "IncidentPipelineStage" GROUP BY 1, 2, 3, 4, 5 HAVING count(*) > 1
        ) AS duplicates) AS duplicate_stage_identity_groups,
       (SELECT count(*) FROM "IncidentRemediationExecution") AS remediation_executions,
       (SELECT count(*) FROM "IncidentRemediationExecutionEvent") AS remediation_audit_events;

-- Assert only in the final run. Intermediate observations use the same queries.
\if :{?assert_final}
\if :assert_final
DO $checks$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM m221_audit.stage_transitions WHERE operation = 'INSERT') OR EXISTS (
    SELECT 1 FROM m221_audit.stage_transitions
    WHERE operation = 'INSERT' AND (
      transaction_id IS DISTINCT FROM predecessor_result_transaction OR
      transaction_id IS DISTINCT FROM predecessor_stage_transaction
    )
  ) THEN
    RAISE EXCEPTION 'A successor was missing its same-transaction predecessor';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" AS s
    JOIN "IncidentRemediationPlan" AS plan ON plan.id = s."resultId"
    WHERE s.kind = 'RECOMMENDATION' AND (
      s.xmin IS DISTINCT FROM plan.xmin OR s."inputId" IS DISTINCT FROM plan."rootCauseAnalysisId"
    )
  ) OR EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" AS s
    WHERE s.kind = 'RECOMMENDATION' AND s.state = 'COMPLETED'
      AND NOT EXISTS (SELECT 1 FROM "IncidentRemediationPlan" AS plan WHERE plan.id = s."resultId")
  ) THEN
    RAISE EXCEPTION 'Recommendation stage and persisted plan did not commit together';
  END IF;

  IF (SELECT count(*) FROM m221_audit.admissions) <> 3 OR
     EXISTS (SELECT 1 FROM m221_audit.admissions GROUP BY rca_id HAVING count(*) > 1) OR
     EXISTS (SELECT 1 FROM m221_audit.admissions WHERE active_slots <> 1 OR reserved_attempts <> 1) OR
     EXISTS (
       SELECT 1 FROM m221_audit.admissions AS a
       FULL JOIN m221_audit.budget_changes AS changes USING (transaction_id)
       WHERE a.reserved_attempts IS DISTINCT FROM changes.added_attempts
     ) OR
     (SELECT COALESCE(sum(used), 0) FROM "RcaRequestBudget") <> 3
  THEN
    RAISE EXCEPTION 'Expected three atomic one-request admissions with concurrency one';
  END IF;

  IF EXISTS (
    SELECT 1 FROM m221_audit.historical_baseline AS baseline
    FULL JOIN m221_audit.historical_artifacts AS actual USING (kind, id)
    WHERE baseline.fingerprint IS DISTINCT FROM actual.fingerprint
  ) OR EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" AS s JOIN "Incident" AS i ON i.id = s."incidentId"
    WHERE NOT i."pipelineEligible"
  ) OR NOT EXISTS (
    SELECT 1 FROM "Incident" AS i JOIN "IncidentAlert" AS ia ON ia."incidentId" = i.id
    JOIN "Alert" AS al ON al.id = ia."alertId"
    WHERE al."alertName" = 'M221Historical' AND NOT i."pipelineEligible"
  ) THEN
    RAISE EXCEPTION 'Historical replay changed intelligence artifacts or scheduled automation';
  END IF;

  IF (SELECT count(*) FROM "IncidentPipelineStage" WHERE kind = 'RECOMMENDATION' AND state = 'COMPLETED') <> 3 OR
     (SELECT count(DISTINCT al."alertName") FROM "IncidentPipelineStage" AS s
      JOIN "IncidentAlert" AS ia ON ia."incidentId" = s."incidentId"
      JOIN "Alert" AS al ON al.id = ia."alertId"
      WHERE al."alertName" IN ('HighPaymentServiceErrorRate', 'M221CapacityA', 'M221CapacityB')
        AND s.kind = 'RECOMMENDATION' AND s.state = 'COMPLETED') <> 3 OR
     NOT EXISTS (
       SELECT 1 FROM "IncidentPipelineStage" AS s
       JOIN "IncidentAlert" AS ia ON ia."incidentId" = s."incidentId"
       JOIN "Alert" AS al ON al.id = ia."alertId"
       WHERE al."alertName" = 'M221Disabled' AND s.kind = 'RCA' AND s.state = 'SKIPPED'
         AND s."failureCode" = 'automatic_rca_disabled' AND s."resultId" IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM "IncidentRootCauseAnalysis" AS rca WHERE rca."evidenceAnalysisId" = s."inputId"
         )
     )
  THEN
    RAISE EXCEPTION 'Expected three completed recommendations and a skipped disabled RCA with no RCA execution';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" AS s
    JOIN "IncidentAlert" AS ia ON ia."incidentId" = s."incidentId"
    JOIN "Alert" AS al ON al.id = ia."alertId"
    JOIN m221_audit.stage_transitions AS t ON t.stage_id = s.id
    WHERE al."alertName" IN ('M221CapacityA', 'M221CapacityB') AND s.kind = 'RCA'
      AND s.state = 'COMPLETED' AND t.state = 'QUOTA_DEFERRED' AND t.failure_code = 'capacity'
  ) THEN
    RAISE EXCEPTION 'Expected one contending RCA to observe capacity deferral before completion';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" AS s
    JOIN "IncidentAlert" AS ia ON ia."incidentId" = s."incidentId"
    JOIN "Alert" AS al ON al.id = ia."alertId"
    WHERE al."alertName" = 'M221Quota' AND s.kind = 'RCA' AND s.state = 'QUOTA_DEFERRED'
      AND s."failureCode" = 'quota' AND s."availableAt" IS NOT NULL AND s."resultId" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM m221_audit.admissions AS admission WHERE admission.evidence_analysis_id = s."inputId"
      )
  ) THEN
    RAISE EXCEPTION 'Expected a durable quota deferral for M221Quota with no provider dispatch';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "Outbox" AS o JOIN "Incident" AS i ON i.id = o."incidentId"
    WHERE i."pipelineEligible" GROUP BY o."incidentId" HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM "IncidentPipelineStage" GROUP BY "collectionId", kind HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM "IncidentEvidenceAnalysis" AS analysis
    JOIN "IncidentContext" AS context USING ("collectionId")
    JOIN "Incident" AS i ON i.id = context."incidentId"
    WHERE i."pipelineEligible" GROUP BY analysis."collectionId" HAVING count(*) > 1
  ) OR EXISTS (SELECT 1 FROM "IncidentRemediationExecution") OR
       EXISTS (SELECT 1 FROM "IncidentRemediationExecutionEvent")
  THEN
    RAISE EXCEPTION 'Duplicate artifacts or remediation activity detected';
  END IF;
END
$checks$;
\echo Final disposable database assertions passed.
\endif
\endif

COMMIT;
