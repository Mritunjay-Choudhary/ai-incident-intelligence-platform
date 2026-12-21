BEGIN;

ALTER TABLE "Outbox"
    ADD COLUMN "collectionAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "collectionRepairAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "collectionClaimToken" UUID,
    ADD COLUMN "collectionLeaseExpiresAt" TIMESTAMP(3);

ALTER TABLE "IncidentPipelineStage"
    ADD COLUMN "failureCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "recoveredAt" TIMESTAMP(3);

COMMIT;
