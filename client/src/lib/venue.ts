export const VENUE_CHANGE_EVENT = "loftn8:venue-change";
export const STAFF_VENUE_CHANGE_EVENT = "loftn8:staff-venue-change";

export const VENUE_OPTIONS = [
  { slug: "loft-zizkov", name: "LOFT№8 Žižkov", shortName: "Žižkov" },
  { slug: "loft-garden", name: "LOFT№8 Garden", shortName: "Garden" },
  { slug: "loft-nekazanka", name: "LOFT№8 Nekázanka", shortName: "Nekázanka" },
] as const;

export type VenueSlug = (typeof VENUE_OPTIONS)[number]["slug"];
export type VenueOption = {
  slug: VenueSlug;
  name: string;
  shortName: string;
};

// The venues whose guests use the app. Žižkov and Garden exist in the data
// but don't use it, so a guest is never offered them.
const APP_VENUE_SLUGS: readonly VenueSlug[] = ["loft-nekazanka"];

// Staff only: the staff app's venue until the login answer names the real one.
const DEFAULT_STAFF_VENUE_SLUG: VenueSlug = "loft-zizkov";
const GUEST_STORAGE_KEY = "selectedGuestVenueSlug";
const LEGACY_STORAGE_KEY = "selectedVenueSlug";
const STAFF_STORAGE_KEY = "selectedStaffVenueSlug";
const TABLE_STORAGE_KEY = "tableCode";

const VENUE_ALIAS_MAP: Record<string, VenueSlug> = {
  pilot: "loft-zizkov",
  zizkov: "loft-zizkov",
  "loft-zizkov": "loft-zizkov",
  garden: "loft-garden",
  "loft-garden": "loft-garden",
  nekazanka: "loft-nekazanka",
  "loft-nekazanka": "loft-nekazanka",
};

export function resolveVenueSlug(raw?: string | null): VenueSlug | null {
  const key = String(raw ?? "")
    .trim()
    .toLowerCase();

  if (!key) return null;
  return VENUE_ALIAS_MAP[key] ?? null;
}

/** The venues a guest can choose (see APP_VENUE_SLUGS). */
export function getAppVenues(): VenueOption[] {
  return VENUE_OPTIONS.filter((venue) => APP_VENUE_SLUGS.includes(venue.slug));
}

function readStoredSlug(key: string): VenueSlug | null {
  if (typeof window === "undefined") return null;

  try {
    return resolveVenueSlug(window.localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeStoredSlug(key: string, slug: VenueSlug | null) {
  if (typeof window === "undefined") return;

  if (!slug) {
    window.localStorage.removeItem(key);
    return;
  }

  window.localStorage.setItem(key, slug);
}

/** The guest's venue (from the QR scan), or null — never a guessed one. */
export function getStoredVenueSlug(): VenueSlug | null {
  return readStoredSlug(GUEST_STORAGE_KEY) ?? readStoredSlug(LEGACY_STORAGE_KEY);
}

export function getStoredStaffVenueSlug(): VenueSlug | null {
  return readStoredSlug(STAFF_STORAGE_KEY) ?? getStoredVenueSlug();
}

export function hasVenueSelection() {
  return getStoredVenueSlug() !== null;
}

export function getStaffVenueSlug() {
  return getStoredStaffVenueSlug() ?? DEFAULT_STAFF_VENUE_SLUG;
}

export function setVenueSlug(slug: string | null) {
  if (typeof window === "undefined") return;

  try {
    const prev = getStoredVenueSlug();
    const resolved = resolveVenueSlug(slug);

    if (!resolved) {
      window.localStorage.removeItem(GUEST_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      window.localStorage.removeItem(TABLE_STORAGE_KEY);
    } else {
      writeStoredSlug(GUEST_STORAGE_KEY, resolved);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (prev && prev !== resolved) {
        window.localStorage.removeItem(TABLE_STORAGE_KEY);
      }
    }

    window.dispatchEvent(
      new CustomEvent(VENUE_CHANGE_EVENT, {
        detail: {
          prevSlug: prev,
          slug: getStoredVenueSlug(),
        },
      })
    );
  } catch {
    // ignore storage failures
  }
}

export function setStaffVenueSlug(slug: string | null) {
  if (typeof window === "undefined") return;

  try {
    const prev = getStoredStaffVenueSlug();
    const resolved = resolveVenueSlug(slug);
    writeStoredSlug(STAFF_STORAGE_KEY, resolved);
    window.dispatchEvent(
      new CustomEvent(STAFF_VENUE_CHANGE_EVENT, {
        detail: {
          prevSlug: prev,
          slug: getStoredStaffVenueSlug(),
        },
      })
    );
  } catch {
    // ignore storage failures
  }
}

function venueOption(raw?: string | null) {
  const slug = resolveVenueSlug(raw ?? getStoredVenueSlug());
  return VENUE_OPTIONS.find((venue) => venue.slug === slug) ?? null;
}

/** «LOFT№8 Nekázanka»; just the brand while no venue is known. */
export function getVenueName(raw?: string | null) {
  return venueOption(raw)?.name ?? "LOFT№8";
}

/** A staff account's venue name without the brand: «LOFT№8 Nekázanka» → «Nekázanka». */
export function shortVenueName(name?: string | null) {
  if (!name) return "";
  return name.replace(/^(LOFT\s*№\s*8|LoftN8|Loft N8|LOFT N8)\s*/i, "").trim();
}

/** «Nekázanka»; empty while no venue is known. */
export function getVenueShortName(raw?: string | null) {
  return venueOption(raw)?.shortName ?? "";
}
