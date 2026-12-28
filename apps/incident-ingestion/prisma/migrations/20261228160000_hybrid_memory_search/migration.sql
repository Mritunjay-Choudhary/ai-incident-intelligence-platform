BEGIN;

-- The original per-hit table still records selected ranks. No rewrite of prior retrievals.
CREATE TABLE "IncidentMemorySearch" (
    "requestId" UUID PRIMARY KEY,
    "queryAnalysisId" UUID NOT NULL REFERENCES "IncidentEvidenceAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "queryHash" CHAR(64) NOT NULL CHECK ("queryHash" ~ '^[a-f0-9]{64}$'),
    "profile" TEXT NOT NULL CHECK ("profile" IN ('local','compose')),
    "retrieverVersion" TEXT NOT NULL,
    "embeddingVersion" INTEGER NOT NULL CHECK ("embeddingVersion" > 0),
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "vectorStatus" TEXT NOT NULL,
    "classification" TEXT NOT NULL CHECK ("classification" IN ('EXACT_MATCH','SIMILAR_MATCH','NO_MATCH')),
    "reason" TEXT,
    "topK" INTEGER NOT NULL CHECK ("topK" BETWEEN 1 AND 10),
    "candidates" JSONB NOT NULL CHECK (jsonb_typeof("candidates") = 'array' AND jsonb_array_length("candidates") <= 64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "IncidentMemorySearch_queryAnalysisId_createdAt_idx"
    ON "IncidentMemorySearch" ("queryAnalysisId", "createdAt");

CREATE TRIGGER memory_search_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON "IncidentMemorySearch"
    FOR EACH STATEMENT EXECUTE FUNCTION reject_memory_mutation();

COMMIT;
