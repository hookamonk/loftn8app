-- Nekázanka only: staff category OTHER (last in «Еда», like TAKE AWAY) with
-- EXTRA BAR (goes to the bar) and EXTRA KITCHEN (goes to the kitchen), 1 Kč
-- each — punched as many times as the extra costs. Staff only: guests never
-- see them. Runs once; skips a venue that already has OTHER.

INSERT INTO "MenuCategory" ("venueId", "name", "nameCs", "sort", "section", "updatedAt")
SELECT v."id", 'OTHER', 'OSTATNÍ',
       COALESCE((SELECT MAX(c."sort") FROM "MenuCategory" c WHERE c."venueId" = v."id" AND c."section" = 'DISHES'), 0) + 1,
       'DISHES', NOW()
FROM "Venue" v
WHERE v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND NOT EXISTS (SELECT 1 FROM "MenuCategory" c WHERE c."venueId" = v."id" AND c."name" = 'OTHER');

INSERT INTO "MenuItem" ("categoryId", "name", "priceCzk", "isActive", "staffOnly", "station", "sort", "updatedAt")
SELECT c."id", x."name", 1, true, true, x."station"::"MenuSection", x."sort", NOW()
FROM "MenuCategory" c
JOIN "Venue" v ON v."id" = c."venueId"
CROSS JOIN (VALUES ('EXTRA BAR', 'DRINKS', 1), ('EXTRA KITCHEN', NULL, 2)) AS x("name", "station", "sort")
WHERE v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND c."name" = 'OTHER'
  AND NOT EXISTS (SELECT 1 FROM "MenuItem" i WHERE i."categoryId" = c."id" AND i."name" = x."name");
