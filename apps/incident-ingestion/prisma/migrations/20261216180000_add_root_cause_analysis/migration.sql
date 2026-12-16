-- CreateEnum
CREATE TYPE "RootCauseExecutionState" AS ENUM ('RESERVED', 'IN_FLIGHT', 'COMPLETED', 'FAILED', 'UNCERTAIN');

-- CreateTable
CREATE TABLE "IncidentRootCauseAnalysis" (
    "id" UUID NOT NULL,
    "evidenceAnalysisId" UUID NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputVersion" INTEGER NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "schemaVersion" TEXT NOT NULL,
    "configuration" JSONB NOT NULL,
    "budget" JSONB NOT NULL,
    "evidenceMap" JSONB NOT NULL,
    "state" "RootCauseExecutionState" NOT NULL DEFAULT 'RESERVED',
    "claimToken" UUID,
    "leaseExpiresAt" TIMESTAMP(3),
    "reservations" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,
    "usage" JSONB,
    "failureCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IncidentRootCauseAnalysis_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IncidentRootCauseAnalysis_requestHash_key" ON "IncidentRootCauseAnalysis"("requestHash");

-- CreateIndex
CREATE INDEX "IncidentRootCauseAnalysis_evidenceAnalysisId_idx" ON "IncidentRootCauseAnalysis"("evidenceAnalysisId");

-- AddForeignKey
ALTER TABLE "IncidentRootCauseAnalysis" ADD CONSTRAINT "IncidentRootCauseAnalysis_evidenceAnalysisId_fkey" FOREIGN KEY ("evidenceAnalysisId") REFERENCES "IncidentEvidenceAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
