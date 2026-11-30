-- «По готовности»: a dish-by-dish ready / carried-out mark on kitchen tickets, and
-- «Позвать официанта» calls from the station tablets.
-- Additive: the running version keeps working while this is applied.

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "readyAt" TIMESTAMP(3),
ADD COLUMN     "servedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "StationTicket" ADD COLUMN     "byReadiness" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "StationCall" (
    "id" TEXT NOT NULL,
    "venueId" INTEGER NOT NULL,
    "shiftId" TEXT NOT NULL,
    "station" "MenuSection" NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ackedById" TEXT,
    "ackedAt" TIMESTAMP(3),

    CONSTRAINT "StationCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StationCall_venueId_shiftId_ackedAt_idx" ON "StationCall"("venueId", "shiftId", "ackedAt");

