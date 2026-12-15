CREATE TABLE "IncidentEvidenceAnalysis" (
    "id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "processorVersion" TEXT NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "configuration" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "aiContext" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentEvidenceAnalysis_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "analysis_input_key"
ON "IncidentEvidenceAnalysis"("collectionId", "processorVersion", "inputHash");

ALTER TABLE "IncidentEvidenceAnalysis" ADD CONSTRAINT "IncidentEvidenceAnalysis_collectionId_fkey"
FOREIGN KEY ("collectionId") REFERENCES "IncidentContext"("collectionId") ON DELETE RESTRICT ON UPDATE CASCADE;
