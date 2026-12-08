"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { api } from "@/lib/api";
import { guestErrorText } from "@/lib/guestErrors";
import { consumeAnonBypassAuthOnce } from "@/lib/guestFlow";
import { getStoredVenueSlug, getVenueCatalog, resolveVenueSlug, setVenueSlug, type VenueSlug } from "@/lib/venue";
import { useSession } from "@/providers/session";
import { useI18n } from "@/providers/i18n";
import type { AuthMeResponse } from "@/types";

function normalizeToTableSlug(raw: string) {
  const value = String(raw || "").trim();
  if (!value) return value;

  if (/^\d+$/.test(value)) return String(Number(value));
  if (/^T\d+$/i.test(value)) return String(Number(value.slice(1)));

  const composite = value.match(/^(\d+)[.,](\d+)$/);
  if (composite) {
    return `${Number(composite[1])}-${Number(composite[2])}`;
  }

  const vip = value.match(/^vip(?:[\s-]?(\d+))?$/i);
  if (vip) {
    return `vip-${Number(vip[1] || "1")}`;
  }

  return value
    .toLowerCase()
    .replace(/[.]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export default function TableEntry() {
  const params = useParams<{ tableCode: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { setTableCode, restoreSession } = useSession();
  const { isCz } = useI18n();
  // The failure itself: its text is picked in the guest's language at render.
  const [err, setErr] = useState<{ error: unknown } | null>(null);
  // A link without the venue on a phone that has never chosen one: ask, never guess.
  const [askVenue, setAskVenue] = useState(false);
  const [pickedVenue, setPickedVenue] = useState<VenueSlug | null>(null);
  // One table, one start. The session provider hands out fresh functions on
  // every render, so this effect re-runs while the table opens; without the
  // guard each re-run POSTed /guest/session again (~6 per scan).
  const startedFor = useRef<string | null>(null);

  useEffect(() => {
    const run = async () => {
      try {
        const raw = decodeURIComponent(params.tableCode);
        const tableCode = normalizeToTableSlug(raw);

        // The venue comes from the QR link (?v=…); only a link without one
        // falls back to the venue this phone already chose.
        const venueFromLink = resolveVenueSlug(searchParams.get("v"));
        const venueSlug = venueFromLink ?? pickedVenue ?? getStoredVenueSlug();
        if (!venueSlug) {
          setAskVenue(true);
          return;
        }
        setAskVenue(false);
        const key = `${venueSlug}|${tableCode}`;
        if (startedFor.current === key) return;
        startedFor.current = key;
        if (getStoredVenueSlug() !== venueSlug) {
          setVenueSlug(venueSlug);
        }

        const created = await api<{
          ok: true;
          session: {
            venue?: { slug: string | null } | null;
          };
        }>("/guest/session", {
          method: "POST",
          body: JSON.stringify({ tableCode, venueSlug }),
        });

        if (created.session.venue?.slug) {
          setVenueSlug(created.session.venue.slug);
        }

        setTableCode(tableCode);
        await restoreSession();

        const me = await api<AuthMeResponse>("/auth/guest/me").catch(() => ({
          authenticated: false,
        } as AuthMeResponse));

        const bypassFromQuery = searchParams.get("guest") === "1";
        const bypassFromStorage = consumeAnonBypassAuthOnce();

        if (me.authenticated || bypassFromQuery || bypassFromStorage) {
          router.replace("/menu");
          return;
        }

        router.replace("/auth");
      } catch (e: unknown) {
        startedFor.current = null;
        setErr({ error: e });
      }
    };

    void run();
  }, [params.tableCode, pickedVenue, isCz, restoreSession, router, searchParams, setTableCode]);

  if (askVenue) {
    return (
      <main className="mx-auto max-w-md px-4 pb-28 pt-5">
        <div className="flex min-h-[40vh] items-start justify-center pt-10">
          <div className="flex w-full flex-col items-center">
            <img src="/logo.svg" alt="LOFT№8" className="h-12 w-12 opacity-90" />
            <div className="mt-3 text-sm font-medium text-white/85">
              {isCz ? "Vyberte podnik" : "Choose your venue"}
            </div>
            <div className="mt-4 flex w-full flex-col gap-2">
              {getVenueCatalog().map((venue) => (
                <button
                  key={venue.slug}
                  type="button"
                  onClick={() => setPickedVenue(venue.slug)}
                  className="h-12 w-full rounded-2xl border border-white/12 bg-white/6 text-sm font-semibold text-white"
                >
                  {venue.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-md px-4 pb-28 pt-5">
      <div className="flex min-h-[40vh] items-start justify-center pt-10">
        <div className="flex flex-col items-center">
          <img
            src="/logo.svg"
            alt="LOFT№8"
            className="h-12 w-12 animate-pulse opacity-90"
          />
          <div className="mt-3 text-sm font-medium text-white/85">{isCz ? "Načítání" : "Loading"}</div>
          <div className="mt-1 text-xs text-white/50">
            {isCz ? "Připojujeme vás ke stolu…" : "Starting your table session…"}
          </div>

          {err ? (
            <div className="mt-4 rounded-2xl border border-red-400/25 bg-red-500/10 p-3 text-sm text-red-200">
              {guestErrorText(err.error, isCz)}
            </div>
          ) : null}
        </div>
      </div>
    </main>
  );
}
