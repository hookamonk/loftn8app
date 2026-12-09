-- Additive: the running version keeps working while this is applied.

-- Changing a password signs out every device that logged in before.
ALTER TABLE "User" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "StaffUser" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;

-- Shift report, «Закрытые счета», admin stats (venue + time); guest receipts (user + time).
CREATE INDEX "PaymentConfirmation_venueId_createdAt_idx" ON "PaymentConfirmation"("venueId", "createdAt");
CREATE INDEX "PaymentConfirmation_userId_createdAt_idx" ON "PaymentConfirmation"("userId", "createdAt");

-- Admin cashback by hand: one operation id, so a repeat never credits twice.
ALTER TABLE "LoyaltyAdjustment" ADD COLUMN "clientOpId" TEXT;
CREATE UNIQUE INDEX "LoyaltyAdjustment_clientOpId_key" ON "LoyaltyAdjustment"("clientOpId");
