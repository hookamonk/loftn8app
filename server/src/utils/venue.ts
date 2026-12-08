import { prisma } from "../db/prisma";
import { venueCandidateSlugs } from "../config/venues";

/**
 * The active venue a slug (or one of its aliases) points to, or null. The one
 * lookup behind every route that takes a venue from the request; each route
 * keeps its own answer for a missing venue.
 */
export function findActiveVenue(rawSlug?: string | null) {
  return prisma.venue.findFirst({
    where: { slug: { in: venueCandidateSlugs(rawSlug) }, isActive: true },
    orderBy: { id: "asc" },
    select: { id: true, slug: true, name: true },
  });
}
