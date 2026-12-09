import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { requireStaffAuth, requireAdminOnly } from "./staff.middleware";
import { HttpError } from "../../utils/httpError";
import { resolveVenueSlug, venueNameBySlug } from "../../config/venues";
import { findActiveVenue } from "../../utils/venue";
import { invalidateMenuCache } from "../menu/menu.routes";

/**
 * ADMIN-only menu editor. Every write targets ONE venue (chosen via `?venue=`)
 * and busts that venue's guest-menu cache so edits appear in the app at once.
 */
export const staffMenuAdminRouter = Router();

staffMenuAdminRouter.use(requireStaffAuth);
staffMenuAdminRouter.use(requireAdminOnly);

const SECTIONS = ["DISHES", "DRINKS", "HOOKAH"] as const;
type Section = (typeof SECTIONS)[number];

/** Menu editing always targets a single, explicit venue (never "all"). */
async function resolveOneVenue(raw: unknown): Promise<{ id: number; slug: string }> {
  const slug = resolveVenueSlug(String(raw ?? ""));
  if (!slug) throw new HttpError(400, "VENUE_REQUIRED", "Choose a venue to edit");

  const venue = await findActiveVenue(slug);
  if (!venue) throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");

  return venue;
}

/** An optional text: emptied in the editor → null (no translation / description). */
function nullableTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// Postgres int4: a larger id or sort would fail in the database (a 500).
const INT4_MAX = 2_147_483_647;
const IdSchema = z.number().int().positive().max(INT4_MAX);
const SortSchema = z.number().int().min(-1_000_000).max(1_000_000);

function parseId(raw: unknown) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > INT4_MAX) throw new HttpError(400, "INVALID_INPUT", "Bad id");
  return id;
}

// ===== READ (full menu incl. inactive items, for editing) =====
staffMenuAdminRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);

    const categories = await prisma.menuCategory.findMany({
      where: { venueId: venue.id },
      orderBy: [{ section: "asc" }, { sort: "asc" }],
      include: {
        items: {
          orderBy: { sort: "asc" },
          include: { _count: { select: { orderItems: true } } },
        },
      },
    });

    res.json({
      ok: true,
      venue: { id: venue.id, slug: venue.slug, name: venueNameBySlug(venue.slug) },
      categories: categories.map((c) => ({
        id: c.id,
        name: c.name,
        nameCs: c.nameCs ?? null,
        section: c.section,
        sort: c.sort,
        items: c.items.map((i) => ({
          id: i.id,
          name: i.name,
          nameCs: i.nameCs ?? null,
          nameRu: i.nameRu ?? null,
          description: i.description,
          descriptionCs: i.descriptionCs ?? null,
          priceCzk: i.priceCzk,
          sort: i.sort,
          isActive: i.isActive,
          staffOnly: i.staffOnly,
          station: i.station,
          imageUrl: i.imageUrl,
          hasOrders: i._count.orderItems > 0,
        })),
      })),
    });
  })
);

// ===== CATEGORIES =====
const CategoryCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // Optional texts: missing, empty or null all mean "none".
  nameCs: z.string().trim().max(120).nullable().optional(),
  section: z.enum(SECTIONS),
  sort: SortSchema.optional(),
});

staffMenuAdminRouter.post(
  "/categories",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const parsed = CategoryCreateSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "Invalid category");
    const body = parsed.data;

    const sort =
      body.sort ??
      ((
        await prisma.menuCategory.aggregate({
          where: { venueId: venue.id, section: body.section as Section },
          _max: { sort: true },
        })
      )._max.sort ?? -1) + 1;

    const category = await prisma.menuCategory.create({
      data: {
        venueId: venue.id,
        name: body.name,
        nameCs: nullableTrimmed(body.nameCs),
        section: body.section as Section,
        sort,
      },
    });

    invalidateMenuCache(venue.id);
    res.json({ ok: true, category: { id: category.id } });
  })
);

const CategoryUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  nameCs: z.string().trim().max(120).nullable().optional(),
  section: z.enum(SECTIONS).optional(),
  sort: SortSchema.optional(),
});

staffMenuAdminRouter.patch(
  "/categories/:id",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const id = parseId(req.params.id);

    const parsed = CategoryUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "Invalid category");
    const body = parsed.data;

    const existing = await prisma.menuCategory.findFirst({
      where: { id, venueId: venue.id },
      select: { id: true },
    });
    if (!existing) throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");

    await prisma.menuCategory.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.nameCs !== undefined ? { nameCs: nullableTrimmed(body.nameCs) } : {}),
        ...(body.section !== undefined ? { section: body.section as Section } : {}),
        ...(body.sort !== undefined ? { sort: body.sort } : {}),
      },
    });

    invalidateMenuCache(venue.id);
    res.json({ ok: true });
  })
);

staffMenuAdminRouter.delete(
  "/categories/:id",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const id = parseId(req.params.id);

    const category = await prisma.menuCategory.findFirst({
      where: { id, venueId: venue.id },
      select: { id: true, _count: { select: { items: true } } },
    });
    if (!category) throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");

    if (category._count.items > 0) {
      throw new HttpError(
        409,
        "CATEGORY_NOT_EMPTY",
        "Move or delete the items in this category first"
      );
    }

    await prisma.menuCategory.delete({ where: { id } });
    invalidateMenuCache(venue.id);
    res.json({ ok: true });
  })
);

// ===== ITEMS =====
// A photo is a site path ("/menu/…", served by the web app) or an https URL.
// Not "//host/…" or "/\host/…": browsers read those as another site's address.
const ImageUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => /^\/(?![/\\])/.test(v) || v.startsWith("https://"), "Image must be /path or https://");

const ItemCreateSchema = z.object({
  categoryId: IdSchema,
  name: z.string().trim().min(1).max(160),
  // Optional texts: missing, empty or null all mean "none".
  nameCs: z.string().trim().max(160).nullable().optional(),
  // How the waiters say it in Russian: their search only.
  nameRu: z.string().trim().max(160).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  descriptionCs: z.string().trim().max(1000).nullable().optional(),
  priceCzk: z.number().int().min(0).max(1_000_000),
  sort: SortSchema.optional(),
  isActive: z.boolean().optional(),
  imageUrl: ImageUrlSchema.nullable().optional(),
  // Only waiters and managers see it.
  staffOnly: z.boolean().optional(),
  // Made by another station than its category's; null = the category's.
  station: z.enum(SECTIONS).nullable().optional(),
});

async function assertCategoryInVenue(categoryId: number, venueId: number) {
  const cat = await prisma.menuCategory.findFirst({
    where: { id: categoryId, venueId },
    select: { id: true },
  });
  if (!cat) throw new HttpError(400, "INVALID_CATEGORY", "Category is not in this venue");
}

staffMenuAdminRouter.post(
  "/items",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const parsed = ItemCreateSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "Invalid item");
    const body = parsed.data;

    await assertCategoryInVenue(body.categoryId, venue.id);

    const sort =
      body.sort ??
      ((
        await prisma.menuItem.aggregate({
          where: { categoryId: body.categoryId },
          _max: { sort: true },
        })
      )._max.sort ?? -1) + 1;

    const item = await prisma.menuItem.create({
      data: {
        categoryId: body.categoryId,
        name: body.name,
        nameCs: nullableTrimmed(body.nameCs),
        nameRu: nullableTrimmed(body.nameRu),
        description: nullableTrimmed(body.description),
        descriptionCs: nullableTrimmed(body.descriptionCs),
        priceCzk: body.priceCzk,
        sort,
        isActive: body.isActive ?? true,
        staffOnly: body.staffOnly ?? false,
        station: body.station ?? null,
        ...(body.imageUrl ? { imageUrl: body.imageUrl } : {}),
      },
    });

    invalidateMenuCache(venue.id);
    res.json({ ok: true, item: { id: item.id } });
  })
);

const ItemUpdateSchema = z.object({
  categoryId: IdSchema.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  nameCs: z.string().trim().max(160).nullable().optional(),
  nameRu: z.string().trim().max(160).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  descriptionCs: z.string().trim().max(1000).nullable().optional(),
  priceCzk: z.number().int().min(0).max(1_000_000).optional(),
  sort: SortSchema.optional(),
  isActive: z.boolean().optional(),
  imageUrl: ImageUrlSchema.nullable().optional(),
  staffOnly: z.boolean().optional(),
  station: z.enum(SECTIONS).nullable().optional(),
});

staffMenuAdminRouter.patch(
  "/items/:id",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const id = parseId(req.params.id);

    const parsed = ItemUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "Invalid item");
    const body = parsed.data;

    // The item must belong to a category in this venue.
    const existing = await prisma.menuItem.findFirst({
      where: { id, category: { venueId: venue.id } },
      select: { id: true },
    });
    if (!existing) throw new HttpError(404, "ITEM_NOT_FOUND", "Item not found");

    // Moving to another category — that category must also be in this venue.
    if (body.categoryId !== undefined) {
      await assertCategoryInVenue(body.categoryId, venue.id);
    }

    await prisma.menuItem.update({
      where: { id },
      data: {
        ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.nameCs !== undefined ? { nameCs: nullableTrimmed(body.nameCs) } : {}),
        ...(body.nameRu !== undefined ? { nameRu: nullableTrimmed(body.nameRu) } : {}),
        ...(body.description !== undefined ? { description: nullableTrimmed(body.description) } : {}),
        ...(body.descriptionCs !== undefined ? { descriptionCs: nullableTrimmed(body.descriptionCs) } : {}),
        ...(body.priceCzk !== undefined ? { priceCzk: body.priceCzk } : {}),
        ...(body.sort !== undefined ? { sort: body.sort } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.imageUrl !== undefined ? { imageUrl: body.imageUrl } : {}),
        ...(body.staffOnly !== undefined ? { staffOnly: body.staffOnly } : {}),
        ...(body.station !== undefined ? { station: body.station } : {}),
      },
    });

    invalidateMenuCache(venue.id);
    res.json({ ok: true });
  })
);

staffMenuAdminRouter.delete(
  "/items/:id",
  asyncHandler(async (req, res) => {
    const venue = await resolveOneVenue(req.query.venue);
    const id = parseId(req.params.id);

    const existing = await prisma.menuItem.findFirst({
      where: { id, category: { venueId: venue.id } },
      select: { id: true, _count: { select: { orderItems: true, cancellations: true } } },
    });
    if (!existing) throw new HttpError(404, "ITEM_NOT_FOUND", "Item not found");

    // Items referenced by past orders (or by a cancelled line) can't be
    // hard-deleted (would break order history / FK) — deactivate them instead
    // so they leave the live menu.
    if (existing._count.orderItems > 0 || existing._count.cancellations > 0) {
      await prisma.menuItem.update({ where: { id }, data: { isActive: false } });
      invalidateMenuCache(venue.id);
      return res.json({ ok: true, softDeleted: true });
    }

    await prisma.menuItem.delete({ where: { id } });
    invalidateMenuCache(venue.id);
    res.json({ ok: true, softDeleted: false });
  })
);
