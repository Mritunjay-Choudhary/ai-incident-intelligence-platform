-- Add a distinct incident status for groups with firing alerts.
ALTER TYPE "IncidentStatus" ADD VALUE 'FIRING';

-- Nullable to preserve any incidents created before group-based ingestion.
ALTER TABLE "Incident" ADD COLUMN "groupKey" TEXT;

CREATE UNIQUE INDEX "Incident_groupKey_key" ON "Incident"("groupKey");
