BEGIN;

ALTER TYPE "IncidentPipelineStageKind" ADD VALUE 'RETRIEVAL';
-- Pin a paid dispatch before provider I/O. Reconciliation cannot change route.
ALTER TABLE "IncidentPipelineStage" ADD COLUMN "rcaRequestHash" CHAR(64);

ALTER TABLE "IncidentRootCauseAnalysis"
    ADD COLUMN "assessmentMode" TEXT NOT NULL DEFAULT 'FRESH',
    ADD COLUMN "memorySearchId" UUID,
    ADD COLUMN "memoryId" UUID,
    ADD COLUMN "memoryHash" CHAR(64),
    ADD CONSTRAINT "IncidentRootCauseAnalysis_memorySearchId_memoryId_fkey"
        FOREIGN KEY ("memorySearchId", "memoryId") REFERENCES "IncidentMemoryRetrieval"("requestId", "memoryId")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rca_memory_provenance" CHECK (
        ("assessmentMode" = 'FRESH' AND "memorySearchId" IS NULL AND "memoryId" IS NULL AND "memoryHash" IS NULL)
        OR ("assessmentMode" IN ('ASSISTED','REUSED') AND "memorySearchId" IS NOT NULL AND "memoryId" IS NOT NULL
            AND "memoryHash" IS NOT NULL AND "memoryHash" ~ '^[a-f0-9]{64}$'
            AND ("assessmentMode" <> 'REUSED' OR
                (state = 'COMPLETED' AND provider = 'memory' AND attempts = 0 AND usage IS NULL
                 AND "claimToken" IS NULL AND "leaseExpiresAt" IS NULL AND result IS NOT NULL)))
    );

COMMIT;
