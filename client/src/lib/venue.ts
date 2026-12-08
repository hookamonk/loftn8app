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

const DEFAULT_VENUE_SLUG: VenueSlug = "loft-zizkov";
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

function normalizeVenueSlug(raw?: string | null): VenueSlug {
  return resolveVenueSlug(raw) ?? DEFAULT_VENUE_SLUG;
}

export function getVenueCatalog(): VenueOption[] {
  return [...VENUE_OPTIONS];
}

function readStoredSlug(key: string): VenueSlug | null {
  if (typeof window === "undefined") return null;

  try {
    const value = window.localStorage.getItem(key);
    return value ? normalizeVenueSlug(value) : null;
  } catch {
    return null;
  }
}

function writeStoredSlug(key: string, slug: string | null) {
  if (typeof window === "undefined") return;

  if (!slug) {
    window.localStorage.removeItem(key);
    return;
  }

  window.localStorage.setItem(key, normalizeVenueSlug(slug));
}

export function getStoredVenueSlug(): VenueSlug | null {
  return readStoredSlug(GUEST_STORAGE_KEY) ?? readStoredSlug(LEGACY_STORAGE_KEY);
}

export function getStoredStaffVenueSlug(): VenueSlug | null {
  return readStoredSlug(STAFF_STORAGE_KEY) ?? getStoredVenueSlug();
}

export function hasVenueSelection() {
  return getStoredVenueSlug() !== null;
}

export function getVenueSlug() {
  return getStoredVenueSlug() ?? DEFAULT_VENUE_SLUG;
}

export function getStaffVenueSlug() {
  return getStoredStaffVenueSlug() ?? DEFAULT_VENUE_SLUG;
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
      const next = resolved;
      writeStoredSlug(GUEST_STORAGE_KEY, next);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (prev && prev !== next) {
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

export function getVenueName(raw?: string | null) {
  const slug = normalizeVenueSlug(raw ?? getVenueSlug());
  return getVenueCatalog().find((venue) => venue.slug === slug)?.name ?? "LOFT№8 Žižkov";
}

/** A staff account's venue name without the brand: «LOFT№8 Nekázanka» → «Nekázanka». */
export function shortVenueName(name?: string | null) {
  if (!name) return "";
  return name.replace(/^(LOFT\s*№\s*8|LoftN8|Loft N8|LOFT N8)\s*/i, "").trim();
}

export function getVenueShortName(raw?: string | null) {
  const slug = normalizeVenueSlug(raw ?? getVenueSlug());
  return getVenueCatalog().find((venue) => venue.slug === slug)?.shortName ?? "Žižkov";
}
