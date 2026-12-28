BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "MemoryEmbeddingState" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "IncidentMemory" (
    "id" UUID NOT NULL,
    "executionId" CHAR(64) NOT NULL,
    "recoveryEventId" BIGINT NOT NULL,
    "planId" UUID NOT NULL,
    "rootCauseAnalysisId" UUID NOT NULL,
    "evidenceAnalysisId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "incidentId" UUID NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "fingerprintVersion" INTEGER NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "contentHash" CHAR(64) NOT NULL,
    "service" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "catalogVersion" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "symptoms" JSONB NOT NULL,
    "findings" JSONB NOT NULL,
    "procedure" JSONB NOT NULL,
    "recovery" JSONB NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentMemory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IncidentMemoryInvalidation" (
    "memoryId" UUID NOT NULL,
    "reason" VARCHAR(48) NOT NULL,
    "operator" VARCHAR(64) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentMemoryInvalidation_pkey" PRIMARY KEY ("memoryId")
);

-- CreateTable
CREATE TABLE "IncidentMemoryEmbedding" (
    "memoryId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "state" "MemoryEmbeddingState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimToken" UUID,
    "leaseExpiresAt" TIMESTAMP(3),
    "failureCode" VARCHAR(48),
    "provider" TEXT,
    "model" TEXT,
    "dimensions" INTEGER,
    "embedding" vector,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IncidentMemoryEmbedding_pkey" PRIMARY KEY ("memoryId","version")
);

-- CreateTable
CREATE TABLE "IncidentMemoryRetrieval" (
    "requestId" UUID NOT NULL,
    "memoryId" UUID NOT NULL,
    "queryAnalysisId" UUID NOT NULL,
    "queryHash" CHAR(64) NOT NULL,
    "retrieverVersion" TEXT NOT NULL,
    "embeddingVersion" INTEGER,
    "rank" INTEGER NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "retrievedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentMemoryRetrieval_pkey" PRIMARY KEY ("requestId","memoryId")
);

-- CreateIndex
CREATE INDEX "memory_lookup_idx" ON "IncidentMemory"("service", "profile", "fingerprintVersion", "fingerprint");

-- CreateIndex
CREATE INDEX "IncidentMemory_incidentId_idx" ON "IncidentMemory"("incidentId");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentMemory_executionId_schemaVersion_key" ON "IncidentMemory"("executionId", "schemaVersion");

-- CreateIndex
CREATE INDEX "IncidentMemoryEmbedding_state_availableAt_idx" ON "IncidentMemoryEmbedding"("state", "availableAt");

-- CreateIndex
CREATE INDEX "IncidentMemoryEmbedding_state_leaseExpiresAt_idx" ON "IncidentMemoryEmbedding"("state", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "IncidentMemoryRetrieval_queryAnalysisId_idx" ON "IncidentMemoryRetrieval"("queryAnalysisId");

-- CreateIndex
CREATE INDEX "IncidentMemoryRetrieval_memoryId_idx" ON "IncidentMemoryRetrieval"("memoryId");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentMemoryRetrieval_requestId_rank_key" ON "IncidentMemoryRetrieval"("requestId", "rank");

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "IncidentRemediationExecution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_recoveryEventId_fkey" FOREIGN KEY ("recoveryEventId") REFERENCES "IncidentRemediationExecutionEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_planId_fkey" FOREIGN KEY ("planId") REFERENCES "IncidentRemediationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_rootCauseAnalysisId_fkey" FOREIGN KEY ("rootCauseAnalysisId") REFERENCES "IncidentRootCauseAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_evidenceAnalysisId_fkey" FOREIGN KEY ("evidenceAnalysisId") REFERENCES "IncidentEvidenceAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "IncidentContext"("collectionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemory" ADD CONSTRAINT "IncidentMemory_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "Incident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemoryInvalidation" ADD CONSTRAINT "IncidentMemoryInvalidation_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "IncidentMemory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemoryEmbedding" ADD CONSTRAINT "IncidentMemoryEmbedding_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "IncidentMemory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemoryRetrieval" ADD CONSTRAINT "IncidentMemoryRetrieval_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "IncidentMemory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentMemoryRetrieval" ADD CONSTRAINT "IncidentMemoryRetrieval_queryAnalysisId_fkey" FOREIGN KEY ("queryAnalysisId") REFERENCES "IncidentEvidenceAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "IncidentMemoryRetrieval" ADD CONSTRAINT "IncidentMemoryRetrieval_memoryId_embeddingVersion_fkey"
    FOREIGN KEY ("memoryId", "embeddingVersion") REFERENCES "IncidentMemoryEmbedding"("memoryId", "version")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "IncidentMemory" ADD CHECK (
    "schemaVersion" > 0 AND "fingerprintVersion" > 0 AND
    "fingerprint" ~ '^[a-f0-9]{64}$' AND "contentHash" ~ '^[a-f0-9]{64}$' AND
    "service" = 'payment-service' AND "profile" IN ('local', 'compose') AND
    "action" IN ('PROPOSE_DISABLE_SIMULATED_ERROR', 'PROPOSE_DISABLE_SIMULATED_LATENCY')
);
ALTER TABLE "IncidentMemoryInvalidation" ADD CHECK (
    "reason" IN ('INCORRECT', 'OBSOLETE', 'UNSAFE') AND "operator" ~ '^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$'
);
ALTER TABLE "IncidentMemoryEmbedding" ADD CHECK (
    "version" > 0 AND "attempts" >= 0 AND "inputHash" ~ '^[a-f0-9]{64}$' AND
    ("state" = 'PROCESSING') = ("claimToken" IS NOT NULL) AND
    ("state" = 'PROCESSING') = ("leaseExpiresAt" IS NOT NULL) AND
    ("state" = 'READY') = ("embedding" IS NOT NULL) AND
    ("state" <> 'READY' OR ("dimensions" IS NOT NULL AND "dimensions" = vector_dims("embedding")
        AND "provider" IS NOT NULL AND "model" IS NOT NULL))
);
ALTER TABLE "IncidentMemoryRetrieval" ADD CHECK (
    "rank" > 0 AND "score" BETWEEN -1 AND 1 AND "queryHash" ~ '^[a-f0-9]{64}$'
);

-- Reject individually valid foreign keys spliced from different recoveries.
CREATE FUNCTION check_memory_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "IncidentRemediationExecution" x
        JOIN "IncidentRemediationExecutionEvent" e ON e."executionId" = x.id
        JOIN "IncidentRemediationPlan" p ON p.id = x."planId"
        JOIN "IncidentRootCauseAnalysis" r ON r.id = p."rootCauseAnalysisId"
        JOIN "IncidentEvidenceAnalysis" a ON a.id = r."evidenceAnalysisId"
        JOIN "IncidentContext" c ON c."collectionId" = a."collectionId"
        WHERE x.id = NEW."executionId" AND e.id = NEW."recoveryEventId"
          AND p.id = NEW."planId" AND r.id = NEW."rootCauseAnalysisId"
          AND a.id = NEW."evidenceAnalysisId" AND c."collectionId" = NEW."collectionId"
          AND c."incidentId" = NEW."incidentId" AND r.state = 'COMPLETED'
          AND p."inputHash" = x."planInputHash" AND p."catalogVersion" = NEW."catalogVersion"
          AND x."policyVersion" = NEW."policyVersion" AND x.action = NEW.action
          AND x.target = NEW.service AND x.profile = NEW.profile
          AND x.state = 'APPLIED' AND e.type IN ('APPLIED', 'RECONCILED')
          AND e.at = NEW."verifiedAt" AND e.details = x.outcome
          AND e.details->>'application' = 'CONFIRMED' AND e.details->>'faultVerification' = 'DISABLED'
          AND e.details #>> '{receipt,lastExecutionId}' = x.id
          AND e.details #>> '{recovery,status}' = 'SYMPTOM_BELOW_THRESHOLD'
          AND (e.details #>> '{recovery,requests}')::numeric >= (x.policy->>'minimumRequests')::numeric
    ) THEN
        RAISE EXCEPTION 'Invalid incident memory origin' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER memory_origin BEFORE INSERT ON "IncidentMemory"
    FOR EACH ROW EXECUTE FUNCTION check_memory_origin();

CREATE FUNCTION reject_memory_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Incident memory history is append-only' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER memory_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON "IncidentMemory"
    FOR EACH STATEMENT EXECUTE FUNCTION reject_memory_mutation();
CREATE TRIGGER invalidation_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON "IncidentMemoryInvalidation"
    FOR EACH STATEMENT EXECUTE FUNCTION reject_memory_mutation();
CREATE TRIGGER retrieval_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON "IncidentMemoryRetrieval"
    FOR EACH STATEMENT EXECUTE FUNCTION reject_memory_mutation();

COMMIT;
