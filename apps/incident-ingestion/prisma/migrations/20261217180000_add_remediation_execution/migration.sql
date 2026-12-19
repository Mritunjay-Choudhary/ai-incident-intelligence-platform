BEGIN;

CREATE TYPE "RemediationExecutionState" AS ENUM
    ('REQUESTED', 'APPROVED', 'REJECTED', 'EXPIRED', 'BLOCKED', 'EXECUTING', 'UNCERTAIN', 'APPLIED');

CREATE TABLE "IncidentRemediationExecution" (
    "id" CHAR(64) PRIMARY KEY CHECK ("id" ~ '^[0-9a-f]{64}$'),
    "planId" UUID NOT NULL REFERENCES "IncidentRemediationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "planInputHash" CHAR(64) NOT NULL CHECK ("planInputHash" ~ '^[0-9a-f]{64}$'),
    "action" TEXT NOT NULL CHECK ("action" IN ('PROPOSE_DISABLE_SIMULATED_ERROR', 'PROPOSE_DISABLE_SIMULATED_LATENCY')),
    "target" TEXT NOT NULL CHECK ("target" = 'payment-service'),
    "profile" TEXT NOT NULL CHECK ("profile" IN ('local', 'compose')),
    "faultRevision" UUID NOT NULL,
    "simulatorInstance" UUID NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "policy" JSONB NOT NULL,
    "approvalDigest" CHAR(64) NOT NULL CHECK ("approvalDigest" ~ '^[0-9a-f]{64}$'),
    "state" "RemediationExecutionState" NOT NULL DEFAULT 'REQUESTED',
    "version" INTEGER NOT NULL DEFAULT 0,
    "requestedBy" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "dispatchDeadline" TIMESTAMP(3),
    "preAction" JSONB,
    "outcome" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "remediation_execution_approval_check" CHECK (
        "expiresAt" > "requestedAt"
        AND (("approvedAt" IS NULL AND "approvedBy" IS NULL)
             OR ("approvedBy" IS NOT NULL AND "approvedAt" IS NOT NULL
                 AND "approvedAt" >= "requestedAt" AND "approvedAt" < "expiresAt"))
        AND ("state" NOT IN ('APPROVED', 'EXECUTING', 'UNCERTAIN', 'APPLIED') OR "approvedAt" IS NOT NULL)
        AND ("state" <> 'REQUESTED' OR "approvedAt" IS NULL)
        AND ("state" NOT IN ('EXECUTING', 'UNCERTAIN', 'APPLIED') OR "dispatchDeadline" IS NOT NULL)
        AND ("dispatchDeadline" IS NULL OR ("approvedAt" IS NOT NULL
             AND "dispatchDeadline" > "approvedAt" AND "dispatchDeadline" <= "expiresAt"
             AND "preAction" IS NOT NULL))
    )
);

CREATE INDEX "IncidentRemediationExecution_planId_idx" ON "IncidentRemediationExecution"("planId");
-- Both faults and both endpoint profiles share the same simulator control boundary.
CREATE UNIQUE INDEX "remediation_execution_active_target" ON "IncidentRemediationExecution"("target")
    WHERE "state" IN ('EXECUTING', 'UNCERTAIN');

CREATE TABLE "IncidentRemediationExecutionEvent" (
    "id" BIGSERIAL PRIMARY KEY,
    "executionId" CHAR(64) NOT NULL REFERENCES "IncidentRemediationExecution"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "type" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "details" JSONB NOT NULL
);

CREATE INDEX "IncidentRemediationExecutionEvent_executionId_id_idx"
    ON "IncidentRemediationExecutionEvent"("executionId", "id");

CREATE FUNCTION guard_remediation_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW."state" <> 'REQUESTED' OR NEW."version" <> 0 OR NEW."dispatchDeadline" IS NOT NULL THEN
            RAISE EXCEPTION 'Remediation executions must start in REQUESTED' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF ROW(OLD."id", OLD."planId", OLD."planInputHash", OLD."action", OLD."target", OLD."profile",
           OLD."faultRevision", OLD."simulatorInstance", OLD."policyVersion", OLD."policy",
           OLD."approvalDigest", OLD."requestedBy", OLD."requestedAt", OLD."expiresAt")
        IS DISTINCT FROM
       ROW(NEW."id", NEW."planId", NEW."planInputHash", NEW."action", NEW."target", NEW."profile",
           NEW."faultRevision", NEW."simulatorInstance", NEW."policyVersion", NEW."policy",
           NEW."approvalDigest", NEW."requestedBy", NEW."requestedAt", NEW."expiresAt")
       OR (OLD."approvedAt" IS NOT NULL AND
           ROW(OLD."approvedAt", OLD."approvedBy") IS DISTINCT FROM ROW(NEW."approvedAt", NEW."approvedBy"))
       OR (OLD."dispatchDeadline" IS NOT NULL AND
           ROW(OLD."dispatchDeadline", OLD."preAction") IS DISTINCT FROM ROW(NEW."dispatchDeadline", NEW."preAction"))
       OR (OLD."approvedAt" IS NULL AND NEW."approvedAt" IS NOT NULL AND NEW."state" <> 'APPROVED')
       OR (OLD."dispatchDeadline" IS NULL AND NEW."dispatchDeadline" IS NOT NULL AND NEW."state" <> 'EXECUTING')
    THEN
        RAISE EXCEPTION 'Remediation execution binding is immutable' USING ERRCODE = '23514';
    END IF;

    IF NEW."version" <> OLD."version" + 1 OR NOT (
        (OLD."state" = 'REQUESTED' AND NEW."state" IN ('APPROVED', 'REJECTED', 'EXPIRED'))
        OR (OLD."state" = 'APPROVED' AND NEW."state" IN ('EXECUTING', 'BLOCKED', 'EXPIRED', 'REJECTED'))
        OR (OLD."state" = 'EXECUTING' AND NEW."state" IN ('APPLIED', 'BLOCKED', 'UNCERTAIN'))
        OR (OLD."state" = 'UNCERTAIN' AND NEW."state" IN ('APPLIED', 'BLOCKED', 'UNCERTAIN'))
        OR (OLD."state" = 'APPLIED' AND NEW."state" = 'APPLIED')
    ) THEN
        RAISE EXCEPTION 'Invalid remediation execution transition' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER remediation_execution_guard
    BEFORE INSERT OR UPDATE ON "IncidentRemediationExecution"
    FOR EACH ROW EXECUTE FUNCTION guard_remediation_execution();

CREATE FUNCTION reject_remediation_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Remediation audit events are append-only' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER remediation_event_append_only
    BEFORE UPDATE OR DELETE ON "IncidentRemediationExecutionEvent"
    FOR EACH ROW EXECUTE FUNCTION reject_remediation_event_mutation();

CREATE TRIGGER remediation_event_no_truncate
    BEFORE TRUNCATE ON "IncidentRemediationExecutionEvent"
    FOR EACH STATEMENT EXECUTE FUNCTION reject_remediation_event_mutation();

COMMIT;
