-- Leftovers nothing reads or writes any more. Apply once the new version is
-- live (the old one still selects these columns).

-- The «stay and order more?» prompt was removed.
ALTER TABLE "GuestSession" DROP COLUMN IF EXISTS "stayOptIn";
-- Guests don't pick dishes for an order request any more.
ALTER TABLE "StaffCall" DROP COLUMN IF EXISTS "requestedItemsJson";

-- Covered by "GuestSession_shiftId_endedAt_tableId_idx" (same leading columns).
DROP INDEX IF EXISTS "GuestSession_shiftId_endedAt_idx";
-- No query sorts or filters by confirmedAt alone.
DROP INDEX IF EXISTS "PaymentRequest_confirmedAt_idx";
