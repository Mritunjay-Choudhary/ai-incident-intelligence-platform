ALTER TABLE "Incident" ADD COLUMN "pipelineEligible" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Outbox" ADD COLUMN "collectionFinalizedAt" TIMESTAMP(3),
    ADD COLUMN "collectionFailureCode" TEXT;
ALTER TABLE "IncidentContext" ADD COLUMN "finalizedAt" TIMESTAMP(3);
ALTER TABLE "IncidentRootCauseAnalysis" ADD COLUMN "automatic" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "IncidentPipelineStageKind" AS ENUM ('ANALYSIS', 'RCA', 'RECOMMENDATION');
CREATE TYPE "IncidentPipelineStageState" AS ENUM (
    'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'QUOTA_DEFERRED', 'UNCERTAIN', 'SKIPPED'
);

CREATE TABLE "IncidentPipelineStage" (
    "id" CHAR(64) NOT NULL,
    "incidentId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "kind" "IncidentPipelineStageKind" NOT NULL,
    "state" "IncidentPipelineStageState" NOT NULL DEFAULT 'PENDING',
    "inputId" UUID NOT NULL,
    "version" CHAR(64) NOT NULL,
    "configuration" JSONB NOT NULL DEFAULT '{}',
    "resultId" UUID,
    "failureCode" TEXT,
    "availableAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "claimToken" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "IncidentPipelineStage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IncidentPipelineStage_incidentId_fkey" FOREIGN KEY ("incidentId")
        REFERENCES "Incident"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "IncidentPipelineStage_collectionId_fkey" FOREIGN KEY ("collectionId")
        REFERENCES "IncidentContext"("collectionId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "RcaRequestBudget" (
    "day" DATE NOT NULL,
    "used" INTEGER NOT NULL,
    CONSTRAINT "RcaRequestBudget_pkey" PRIMARY KEY ("day")
);

CREATE INDEX "outbox_unfinalized_collection_idx" ON "Outbox"("status", "collectionFinalizedAt", "id");
CREATE INDEX "rca_automatic_in_flight_idx" ON "IncidentRootCauseAnalysis"("automatic", "state", "leaseExpiresAt");
CREATE INDEX "pipeline_stage_poll_idx" ON "IncidentPipelineStage"("state", "availableAt", "id");
CREATE INDEX "IncidentPipelineStage_incidentId_collectionId_idx" ON "IncidentPipelineStage"("incidentId", "collectionId");
