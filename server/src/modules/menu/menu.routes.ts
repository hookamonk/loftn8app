import { Router } from "express";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { publicVenueSlug, resolveVenueSlug, venueNameBySlug } from "../../config/venues";
import { findActiveVenue } from "../../utils/venue";
import { HttpError } from "../../utils/httpError";

export const menuRouter = Router();

const MENU_CACHE_TTL_MS = 30 * 1000;

type MenuPayload = {
  venue: { id: number; name: string; slug: string };
  categories: Array<{
    id: number;
    name: string;
    nameCs: string | null;
    sort: number;
    section: string;
    items: Array<{
      id: number;
      name: string;
      nameCs: string | null;
      description: string | null;
      descriptionCs: string | null;
      priceCzk: number;
      imageUrl: string | null;
      /** Staff menu only: the station that makes it when not its category's. */
      station?: string | null;
    }>;
  }>;
};

function sanitizeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "#") return null;
  return trimmed;
}

/**
 * Guests get the menu without the staff-only items (sides punched to a dish,
 * rentals); waiters and managers get everything — cached separately.
 */
type MenuAudience = "guest" | "staff";

const menuCache = new Map<
  string,
  {
    expiresAt: number;
    payload: MenuPayload;
  }
>();

const cacheKey = (venueId: number, audience: MenuAudience) => `${venueId}:${audience}`;

// Bumped by every invalidation: a rebuild that started before an edit was
// saved must not put its (stale) result into the cache.
const menuGeneration = new Map<number, number>();

/**
 * Drop the cached menus of a venue so the next request rebuilds them.
 * Called by the admin menu editor after every write, so edits show up in the
 * guest and staff apps immediately instead of after the 30s TTL.
 */
export function invalidateMenuCache(venueId: number) {
  menuGeneration.set(venueId, (menuGeneration.get(venueId) ?? 0) + 1);
  menuCache.delete(cacheKey(venueId, "guest"));
  menuCache.delete(cacheKey(venueId, "staff"));
}

async function resolveVenue(rawVenueSlug?: string | null) {
  const requestedVenue = resolveVenueSlug(rawVenueSlug);
  if (!requestedVenue) {
    throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");
  }

  const existing = await findActiveVenue(rawVenueSlug);
  if (existing) return existing;

  throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");
}

async function menuFor(venue: { id: number; slug: string }, audience: MenuAudience): Promise<MenuPayload> {
  const now = Date.now();
  const key = cacheKey(venue.id, audience);
  const cached = menuCache.get(key);
  if (cached && cached.expiresAt > now) return cached.payload;

  // The menu is read as the admin editor left it — categories are never
  // re-created or re-sorted here (the seed sets up the default structure).
  const generation = menuGeneration.get(venue.id) ?? 0;

  const categories = await prisma.menuCategory.findMany({
    where: { venueId: venue.id },
    orderBy: [{ section: "asc" }, { sort: "asc" }],
    include: {
      items: {
        where: { isActive: true, ...(audience === "guest" ? { staffOnly: false } : {}) },
        orderBy: { sort: "asc" },
      },
    },
  });

  const payload: MenuPayload = {
    venue: { id: venue.id, name: venueNameBySlug(venue.slug), slug: publicVenueSlug(venue.slug) },
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      nameCs: c.nameCs ?? null,
      sort: c.sort,
      section: c.section,
      items: c.items.map((i) => ({
        id: i.id,
        name: i.name,
        nameCs: i.nameCs ?? null,
        description: i.description,
        descriptionCs: i.descriptionCs ?? null,
        priceCzk: i.priceCzk,
        imageUrl: sanitizeImageUrl(i.imageUrl),
        ...(audience === "staff" ? { station: i.station ?? null } : {}),
      })),
    })),
  };

  if ((menuGeneration.get(venue.id) ?? 0) === generation) {
    menuCache.set(key, { expiresAt: now + MENU_CACHE_TTL_MS, payload });
  }
  return payload;
}

/** The waiters' and managers' menu: everything active, staff-only items included. */
export async function staffMenu(venueId: number) {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true, slug: true } });
  if (!venue) throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");
  return menuFor(venue, "staff");
}

menuRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const requestedVenueSlug = String(req.headers["x-venue-slug"] ?? req.query?.venueSlug ?? "").trim();
    const venue = await resolveVenue(requestedVenueSlug);
    const payload = await menuFor(venue, "guest");
    res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=30");
    res.json(payload);
  })
);
