import type { VenueSlug } from "@/lib/venue";

/**
 * The poster laid over the guest's menu once per visit («поп-ап»). One promo
 * at a time: to change it, put the new picture in /public/promo and edit this
 * object; to stop it early, set PROMO to null.
 */
export type Promo = {
  /** Changing the id shows the new poster again to guests who closed the old one. */
  id: string;
  image: string;
  alt: string;
  venues: readonly VenueSlug[];
  /** Shown until this moment (ISO time with the Prague offset). */
  until: string;
};

export const PROMO: Promo | null = {
  id: "newyear-2027",
  image: "/promo/newyear-2027.jpg",
  alt: "LOFT№8 Nekázanka — New Year 2027",
  venues: ["loft-nekazanka"],
  // 31 December 2026, 12:00 in Prague (winter time, UTC+1).
  until: "2026-12-31T12:00:00+01:00",
};
