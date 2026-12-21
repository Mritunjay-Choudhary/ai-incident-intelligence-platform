\set ON_ERROR_STOP on
BEGIN;

DO $guard$
BEGIN
  IF current_database() <> 'm221_pipeline' THEN
    RAISE EXCEPTION 'Expected the disposable m221_pipeline database';
  END IF;
END
$guard$;

CREATE SCHEMA m221_audit;

CREATE TABLE m221_audit.stage_transitions (
  stage_id char(64) NOT NULL,
  kind text NOT NULL,
  operation text NOT NULL,
  state text NOT NULL,
  failure_code text,
  observed_at timestamptz NOT NULL,
  transaction_id xid NOT NULL,
  predecessor_result_transaction xid,
  predecessor_stage_transaction xid
);

CREATE TABLE m221_audit.admissions (
  rca_id uuid NOT NULL,
  evidence_analysis_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  transaction_id xid NOT NULL,
  reserved_attempts integer NOT NULL,
  active_slots bigint NOT NULL
);

CREATE TABLE m221_audit.budget_changes (
  day date NOT NULL,
  transaction_id xid NOT NULL,
  added_attempts integer NOT NULL
);

-- Fingerprint existing analysis, RCA and plans for historical incidents so this
-- audit detects additions, removals and modifications without storing content.
CREATE VIEW m221_audit.historical_artifacts AS
  SELECT 'ANALYSIS' AS kind, analysis.id, md5(to_jsonb(analysis)::text) AS fingerprint
  FROM "IncidentEvidenceAnalysis" AS analysis
  JOIN "IncidentContext" AS context USING ("collectionId")
  JOIN "Incident" AS incident ON incident.id = context."incidentId"
  WHERE NOT incident."pipelineEligible"
UNION ALL
  SELECT 'RCA', rca.id, md5(to_jsonb(rca)::text)
  FROM "IncidentRootCauseAnalysis" AS rca
  JOIN "IncidentEvidenceAnalysis" AS analysis ON analysis.id = rca."evidenceAnalysisId"
  JOIN "IncidentContext" AS context USING ("collectionId")
  JOIN "Incident" AS incident ON incident.id = context."incidentId"
  WHERE NOT incident."pipelineEligible"
UNION ALL
  SELECT 'RECOMMENDATION', plan.id, md5(to_jsonb(plan)::text)
  FROM "IncidentRemediationPlan" AS plan
  JOIN "IncidentRootCauseAnalysis" AS rca ON rca.id = plan."rootCauseAnalysisId"
  JOIN "IncidentEvidenceAnalysis" AS analysis ON analysis.id = rca."evidenceAnalysisId"
  JOIN "IncidentContext" AS context USING ("collectionId")
  JOIN "Incident" AS incident ON incident.id = context."incidentId"
  WHERE NOT incident."pipelineEligible";

CREATE TABLE m221_audit.historical_baseline AS
  TABLE m221_audit.historical_artifacts;

CREATE FUNCTION m221_audit.record_stage_transition()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE
  predecessor_result_transaction xid;
  predecessor_stage_transaction xid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    CASE NEW.kind
      WHEN 'ANALYSIS' THEN
        SELECT context.xmin, outbox.xmin
        INTO predecessor_result_transaction, predecessor_stage_transaction
        FROM "IncidentContext" AS context
        JOIN "Outbox" AS outbox USING ("collectionId", "incidentId")
        WHERE context.id = NEW."inputId" AND context."collectionId" = NEW."collectionId"
          AND context."incidentId" = NEW."incidentId" AND context."finalizedAt" IS NOT NULL
          AND outbox."collectionFinalizedAt" = context."finalizedAt";
      WHEN 'RCA' THEN
        SELECT analysis.xmin, stage.xmin
        INTO predecessor_result_transaction, predecessor_stage_transaction
        FROM "IncidentEvidenceAnalysis" AS analysis
        JOIN "IncidentPipelineStage" AS stage ON stage."resultId" = analysis.id
        WHERE analysis.id = NEW."inputId" AND analysis."collectionId" = NEW."collectionId"
          AND stage."collectionId" = NEW."collectionId" AND stage."incidentId" = NEW."incidentId"
          AND stage.kind = 'ANALYSIS' AND stage.state = 'COMPLETED';
      WHEN 'RECOMMENDATION' THEN
        SELECT rca.xmin, stage.xmin
        INTO predecessor_result_transaction, predecessor_stage_transaction
        FROM "IncidentRootCauseAnalysis" AS rca
        JOIN "IncidentEvidenceAnalysis" AS analysis ON analysis.id = rca."evidenceAnalysisId"
        JOIN "IncidentPipelineStage" AS stage ON stage."resultId" = rca.id
        WHERE rca.id = NEW."inputId" AND analysis."collectionId" = NEW."collectionId"
          AND rca.state = 'COMPLETED' AND rca.result IS NOT NULL
          AND stage."collectionId" = NEW."collectionId" AND stage."incidentId" = NEW."incidentId"
          AND stage.kind = 'RCA' AND stage.state = 'COMPLETED';
    END CASE;
  END IF;
  IF TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state OR OLD."failureCode" IS DISTINCT FROM NEW."failureCode" THEN
    INSERT INTO m221_audit.stage_transitions VALUES (
      NEW.id, NEW.kind, TG_OP, NEW.state, NEW."failureCode", clock_timestamp(),
      pg_current_xact_id()::xid, predecessor_result_transaction, predecessor_stage_transaction
    );
  END IF;
  RETURN NULL;
END
$function$;

CREATE TRIGGER m221_audit_stage_transition
AFTER INSERT OR UPDATE ON "IncidentPipelineStage"
FOR EACH ROW EXECUTE FUNCTION m221_audit.record_stage_transition();

CREATE FUNCTION m221_audit.record_admission()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE
  observed_at timestamptz := clock_timestamp();
BEGIN
  INSERT INTO m221_audit.admissions
  SELECT NEW.id, NEW."evidenceAnalysisId", observed_at, pg_current_xact_id()::xid,
    (NEW.configuration->>'maxAttempts')::integer, count(*)
  FROM "IncidentRootCauseAnalysis"
  WHERE automatic AND state = 'IN_FLIGHT'
    AND "leaseExpiresAt" > observed_at AT TIME ZONE 'UTC';
  RETURN NULL;
END
$function$;

CREATE TRIGGER m221_audit_rca_admission
AFTER UPDATE ON "IncidentRootCauseAnalysis"
FOR EACH ROW WHEN (OLD.state = 'RESERVED' AND NEW.state = 'IN_FLIGHT' AND NEW.automatic)
EXECUTE FUNCTION m221_audit.record_admission();

CREATE FUNCTION m221_audit.record_budget_change()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  INSERT INTO m221_audit.budget_changes VALUES (
    NEW.day, pg_current_xact_id()::xid, NEW.used - CASE WHEN TG_OP = 'UPDATE' THEN OLD.used ELSE 0 END
  );
  RETURN NULL;
END
$function$;

CREATE TRIGGER m221_audit_budget_change
AFTER INSERT OR UPDATE ON "RcaRequestBudget"
FOR EACH ROW EXECUTE FUNCTION m221_audit.record_budget_change();

COMMIT;
