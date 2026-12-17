-- CreateTable
CREATE TABLE "IncidentRemediationPlan" (
    "id" UUID NOT NULL,
    "rootCauseAnalysisId" UUID NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "catalogVersion" TEXT NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "inputState" JSONB NOT NULL,
    "configuration" JSONB NOT NULL,
    "executionAllowed" BOOLEAN NOT NULL DEFAULT false,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentRemediationPlan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IncidentRemediationPlan_execution_prohibited" CHECK (NOT "executionAllowed")
);

-- CreateIndex
CREATE UNIQUE INDEX "IncidentRemediationPlan_inputHash_key" ON "IncidentRemediationPlan"("inputHash");

-- CreateIndex
CREATE INDEX "IncidentRemediationPlan_rootCauseAnalysisId_idx" ON "IncidentRemediationPlan"("rootCauseAnalysisId");

-- AddForeignKey
ALTER TABLE "IncidentRemediationPlan" ADD CONSTRAINT "IncidentRemediationPlan_rootCauseAnalysisId_fkey" FOREIGN KEY ("rootCauseAnalysisId") REFERENCES "IncidentRootCauseAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
