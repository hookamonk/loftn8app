-- «Готово» now sends a ticket straight to the table: nobody marks «Выдано».
-- Tickets of the open shift still waiting for «Выдано» are finished the same
-- way, and their orders become «ready» for the guests (they can ask for the
-- bill). Apply once the new version is live — the old one still waits for «Выдано».

UPDATE "OrderItem" i
SET "servedAt" = i."readyAt"
FROM "StationTicket" t, "Shift" s
WHERE t."id" = i."ticketId"
  AND s."id" = t."shiftId"
  AND s."status" = 'OPEN'
  AND i."readyAt" IS NOT NULL
  AND i."servedAt" IS NULL;

UPDATE "StationTicket" t
SET "status" = 'SERVED',
    "servedAt" = COALESCE(t."readyAt", NOW()),
    "servedById" = t."readyById",
    "updatedAt" = NOW()
FROM "Shift" s
WHERE s."id" = t."shiftId"
  AND s."status" = 'OPEN'
  AND t."status" = 'READY';

UPDATE "Order" o
SET "status" = 'DELIVERED',
    "updatedAt" = NOW()
WHERE o."status" IN ('NEW', 'ACCEPTED', 'IN_PROGRESS')
  AND EXISTS (
    SELECT 1 FROM "StationTicket" t JOIN "Shift" s ON s."id" = t."shiftId"
    WHERE t."orderId" = o."id" AND s."status" = 'OPEN' AND t."status" <> 'CANCELLED'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "StationTicket" t
    WHERE t."orderId" = o."id" AND t."status" NOT IN ('SERVED', 'CANCELLED')
  );
