-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'DISPATCHED');

-- CreateTable
CREATE TABLE "Outbox" (
    "id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "incidentId" UUID NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "dispatchedAt" TIMESTAMP(3),
    "claimToken" UUID,
    "leaseExpiresAt" TIMESTAMP(3),

    CONSTRAINT "Outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Outbox_collectionId_key" ON "Outbox"("collectionId");

-- CreateIndex
CREATE UNIQUE INDEX "Outbox_incidentId_key" ON "Outbox"("incidentId");

-- CreateIndex
CREATE INDEX "Outbox_status_leaseExpiresAt_createdAt_idx" ON "Outbox"("status", "leaseExpiresAt", "createdAt");

-- AddForeignKey
ALTER TABLE "Outbox" ADD CONSTRAINT "Outbox_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "Incident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
