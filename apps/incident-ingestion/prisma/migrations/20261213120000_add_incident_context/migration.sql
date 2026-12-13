-- CreateEnum
CREATE TYPE "IncidentContextStatus" AS ENUM ('COMPLETE', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "ContextSourceStatus" AS ENUM ('SUCCESS', 'EMPTY', 'FAILED');

-- CreateTable
CREATE TABLE "IncidentContext" (
    "id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "incidentId" UUID NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "windowEnd" TIMESTAMP(3) NOT NULL,
    "status" "IncidentContextStatus" NOT NULL,
    "metricsStatus" "ContextSourceStatus" NOT NULL,
    "logsStatus" "ContextSourceStatus" NOT NULL,
    "tracesStatus" "ContextSourceStatus" NOT NULL,
    "metricsData" JSONB,
    "logsData" JSONB,
    "tracesData" JSONB,
    "metricsError" JSONB,
    "logsError" JSONB,
    "tracesError" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IncidentContext_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IncidentContext_collectionId_key" ON "IncidentContext"("collectionId");

-- CreateIndex
CREATE INDEX "IncidentContext_incidentId_capturedAt_idx" ON "IncidentContext"("incidentId", "capturedAt");

-- AddForeignKey
ALTER TABLE "IncidentContext" ADD CONSTRAINT "IncidentContext_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "Incident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
