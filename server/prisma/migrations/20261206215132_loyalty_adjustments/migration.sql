-- AlterTable
ALTER TABLE "LoyaltyTransaction" ALTER COLUMN "paymentConfirmationId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "LoyaltyAdjustment" (
    "id" TEXT NOT NULL,
    "venueId" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "amountCzk" INTEGER NOT NULL,
    "reason" TEXT,
    "loyaltyTxnId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoyaltyAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LoyaltyAdjustment_loyaltyTxnId_key" ON "LoyaltyAdjustment"("loyaltyTxnId");

-- CreateIndex
CREATE INDEX "LoyaltyAdjustment_userId_venueId_createdAt_idx" ON "LoyaltyAdjustment"("userId", "venueId", "createdAt");

-- AddForeignKey
ALTER TABLE "LoyaltyAdjustment" ADD CONSTRAINT "LoyaltyAdjustment_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyAdjustment" ADD CONSTRAINT "LoyaltyAdjustment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyAdjustment" ADD CONSTRAINT "LoyaltyAdjustment_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "StaffUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyAdjustment" ADD CONSTRAINT "LoyaltyAdjustment_loyaltyTxnId_fkey" FOREIGN KEY ("loyaltyTxnId") REFERENCES "LoyaltyTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
