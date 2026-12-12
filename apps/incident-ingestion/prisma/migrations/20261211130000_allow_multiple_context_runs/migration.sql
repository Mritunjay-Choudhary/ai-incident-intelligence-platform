-- Keep the initial-run id on Incident as the concurrency-safe one-time marker.
ALTER TABLE "Incident" ADD COLUMN "initialContextCollectionId" UUID;

-- Preserve initial jobs created by the previous Outbox schema before dropping
-- its per-incident uniqueness constraint.
UPDATE "Incident" AS incident
SET "initialContextCollectionId" = outbox."collectionId"
FROM "Outbox" AS outbox
WHERE outbox."incidentId" = incident."id";

CREATE UNIQUE INDEX "Incident_initialContextCollectionId_key"
ON "Incident"("initialContextCollectionId");

DROP INDEX "Outbox_incidentId_key";

CREATE INDEX "Outbox_incidentId_idx" ON "Outbox"("incidentId");
