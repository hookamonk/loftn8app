-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "parentItemId" TEXT;

-- CreateIndex
CREATE INDEX "OrderItem_parentItemId_idx" ON "OrderItem"("parentItemId");

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_parentItemId_fkey" FOREIGN KEY ("parentItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
