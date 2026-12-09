import { prisma } from "../db/prisma";
import { resolveVenueSlug, venueCandidateSlugs } from "../config/venues";
import { HttpError } from "./httpError";

/**
 * The active venue a slug (or one of its aliases) points to, or null — also
 * for an empty or unknown slug, never a default venue. The one lookup behind
 * every route that takes a venue from the request.
 */
export async function findActiveVenue(rawSlug?: string | null) {
  const slug = resolveVenueSlug(rawSlug);
  if (!slug) return null;
  return prisma.venue.findFirst({
    where: { slug: { in: venueCandidateSlugs(slug) }, isActive: true },
    orderBy: { id: "asc" },
    select: { id: true, slug: true, name: true },
  });
}

/**
 * The venue a guest request names (QR link, the app's header). None → 400
 * VENUE_REQUIRED; unknown or closed → 404 VENUE_NOT_FOUND. Never a default:
 * a scan without a venue must not open a table in another venue.
 */
export async function requireActiveVenue(rawSlug?: string | null) {
  if (!String(rawSlug ?? "").trim()) throw new HttpError(400, "VENUE_REQUIRED", "Venue is required");
  const venue = await findActiveVenue(rawSlug);
  if (!venue) throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");
  return venue;
}
