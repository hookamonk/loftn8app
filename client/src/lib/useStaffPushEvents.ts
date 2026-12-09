"use client";

import { useEffect } from "react";
import type { MenuSection } from "@/types";
import { getStaffVenueSlug, resolveVenueSlug } from "@/lib/venue";

/** What the service worker posts to open staff pages (see public/sw.js). */
type StaffPushPayload = {
  kind?: string;
  tag?: string;
  tableCode?: string | null;
  station?: MenuSection | null;
  /** Tapped notification (not a new alert): refresh only, no sound. */
  opened?: boolean;
  venueSlug?: string | null;
};

/**
 * Web push received while a staff page is open. The page decides about the
 * sound itself (it dedupes push, the live channel and its own refresh).
 */
export function useStaffPushEvents(onEvent: (p: StaffPushPayload) => void) {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const handler = (e: MessageEvent) => {
      const data = e.data;
      if (!data || data.type !== "STAFF_PUSH") return;

      const payload = (data.payload ?? {}) as StaffPushPayload;
      const payloadVenue = resolveVenueSlug(payload.venueSlug ?? null);
      if (payloadVenue && payloadVenue !== getStaffVenueSlug()) {
        return;
      }

      onEvent(payload);
    };

    navigator.serviceWorker.addEventListener("message", handler);
    return () => navigator.serviceWorker.removeEventListener("message", handler);
  }, [onEvent]);
}
