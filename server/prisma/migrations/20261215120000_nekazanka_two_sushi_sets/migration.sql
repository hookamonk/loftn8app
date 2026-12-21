-- Nekázanka only (Žižkov and Garden untouched): two sushi sets, as on loftn8.cz.
--   SUSHI SET 1 · 995 Kč  — no longer sold: hidden (its past orders keep it).
--   SUSHI SET 2 · 1165 Kč → SUSHI SET 1, «2x fusion roll, 2x ura maki».
--   SUSHI SET 3 · 1550 Kč → SUSHI SET 2, «4x fusion roll» (unchanged).
-- Prices and photos stay. Every step matches venue + name + price and never
-- leaves two active sets with one name: a menu changed meanwhile is left alone.

UPDATE "MenuItem" i
SET "isActive" = false, "updatedAt" = NOW()
FROM "MenuCategory" c, "Venue" v
WHERE c."id" = i."categoryId" AND v."id" = c."venueId"
  AND v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND i."name" = 'SUSHI SET 1' AND i."priceCzk" = 995 AND i."isActive" = true;

UPDATE "MenuItem" i
SET "name" = 'SUSHI SET 1', "nameCs" = 'SUSHI SET 1', "nameRu" = 'суши сет 1',
    "description" = '2x fusion roll, 2x ura maki', "descriptionCs" = '2x fusion roll, 2x ura maki',
    "updatedAt" = NOW()
FROM "MenuCategory" c, "Venue" v
WHERE c."id" = i."categoryId" AND v."id" = c."venueId"
  AND v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND i."name" = 'SUSHI SET 2' AND i."priceCzk" = 1165 AND i."isActive" = true
  AND NOT EXISTS (
    SELECT 1 FROM "MenuItem" o JOIN "MenuCategory" oc ON oc."id" = o."categoryId"
    WHERE oc."venueId" = v."id" AND o."isActive" = true AND o."name" = 'SUSHI SET 1'
  );

UPDATE "MenuItem" i
SET "name" = 'SUSHI SET 2', "nameCs" = 'SUSHI SET 2', "nameRu" = 'суши сет 2', "updatedAt" = NOW()
FROM "MenuCategory" c, "Venue" v
WHERE c."id" = i."categoryId" AND v."id" = c."venueId"
  AND v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND i."name" = 'SUSHI SET 3' AND i."priceCzk" = 1550 AND i."isActive" = true
  AND NOT EXISTS (
    SELECT 1 FROM "MenuItem" o JOIN "MenuCategory" oc ON oc."id" = o."categoryId"
    WHERE oc."venueId" = v."id" AND o."isActive" = true AND o."name" = 'SUSHI SET 2'
  );
