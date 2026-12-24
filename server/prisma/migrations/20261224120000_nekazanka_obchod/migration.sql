-- Nekázanka only (Žižkov and Garden untouched): staff category OBCHOD in «Еда»,
-- right before TAKE AWAY, with the six take-home portions sold in the shop
-- (as in Septim). Staff only: guests never see them. They go to the kitchen.
-- The portion sits in the description, as everywhere in the menu. Runs once:
-- a venue that already has OBCHOD is left alone.

-- Make room before TAKE AWAY: it and what follows it (OTHER) move one down.
UPDATE "MenuCategory" c
SET "sort" = c."sort" + 1, "updatedAt" = NOW()
FROM "Venue" v
WHERE v."id" = c."venueId"
  AND v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND c."section" = 'DISHES'
  AND c."sort" >= (
    SELECT ta."sort" FROM "MenuCategory" ta
    WHERE ta."venueId" = v."id" AND ta."section" = 'DISHES' AND ta."name" = 'TAKE AWAY'
    ORDER BY ta."id" LIMIT 1
  )
  AND NOT EXISTS (SELECT 1 FROM "MenuCategory" o WHERE o."venueId" = v."id" AND o."name" = 'OBCHOD');

-- OBCHOD takes TAKE AWAY's old place; without a TAKE AWAY it goes last in «Еда».
INSERT INTO "MenuCategory" ("venueId", "name", "nameCs", "sort", "section", "updatedAt")
SELECT v."id", 'OBCHOD', 'OBCHOD',
       COALESCE(
         (SELECT ta."sort" - 1 FROM "MenuCategory" ta
          WHERE ta."venueId" = v."id" AND ta."section" = 'DISHES' AND ta."name" = 'TAKE AWAY'
          ORDER BY ta."id" LIMIT 1),
         (SELECT MAX(c."sort") + 1 FROM "MenuCategory" c WHERE c."venueId" = v."id" AND c."section" = 'DISHES'),
         1
       ),
       'DISHES', NOW()
FROM "Venue" v
WHERE v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND NOT EXISTS (SELECT 1 FROM "MenuCategory" o WHERE o."venueId" = v."id" AND o."name" = 'OBCHOD');

INSERT INTO "MenuItem" (
  "categoryId", "name", "nameCs", "nameRu", "description", "descriptionCs",
  "priceCzk", "isActive", "staffOnly", "sort", "updatedAt"
)
SELECT c."id", x."name", x."nameCs", x."nameRu", x."portion", x."portion",
       x."price", true, true, x."sort", NOW()
FROM "MenuCategory" c
JOIN "Venue" v ON v."id" = c."venueId"
CROSS JOIN (VALUES
  ('OKROSHKA WITH BEEF',       'Okroshka s hovězím masem', 'окрошка с говядиной',         '1,6L',  595, 1),
  ('HERRING UNDER A FUR COAT', 'Sled pod šubou',           'селёдка под шубой, сельдь, шуба', '1kg',   370, 2),
  ('SALMON ON A FUR COAT',     'Losos na šubě',            'лосось под шубой, шуба',      '1kg',   510, 3),
  ('TOM YAM KUNG',             'Tom Yam Kung',             'том ям',                      '1,35L', 465, 4),
  ('CHICKEN SOUP',             'Kuřecí polévka',           'куриный суп, бульон',         '1,4L',  360, 5),
  ('BORSCHT',                  'Boršč',                    'борщ',                        '1,6L',  560, 6)
) AS x("name", "nameCs", "nameRu", "portion", "price", "sort")
WHERE v."slug" IN ('nekazanka', 'loft-nekazanka')
  AND c."name" = 'OBCHOD'
  AND NOT EXISTS (SELECT 1 FROM "MenuItem" i WHERE i."categoryId" = c."id" AND i."name" = x."name");
