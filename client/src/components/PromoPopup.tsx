"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PROMO } from "@/lib/promo";
import { storage } from "@/lib/storage";
import { useEscapeToClose } from "@/lib/useModalA11y";
import { useI18n } from "@/providers/i18n";
import { useSession } from "@/providers/session";

// setTimeout can't wait longer than this (~24.8 days); a later end is checked on the next visit.
const MAX_TIMER_MS = 2 ** 31 - 1;
// The poster fades in and out (no flash over the menu).
const FADE_MS = 300;

/**
 * The promo poster over the menu. Shown once per visit: closed (✕ or a tap
 * outside) → not again in this visit, a re-scan of the same table included.
 * A new visit (after the bill is paid and the table closed) shows it again.
 * Only for the promo's venues and until its end time; if the picture can't be
 * loaded nothing is shown at all.
 */
export function PromoPopup() {
  const { sessionReady, visit } = useSession();
  const { isCz } = useI18n();
  const closedKey = PROMO ? `promo:${PROMO.id}:closedVisit` : "";
  // The visit in which the guest closed it (only the last one is kept).
  const [closedVisit, setClosedVisit] = useState<string | null>(() =>
    PROMO ? storage.get<string | null>(closedKey, null) : null
  );
  const [over, setOver] = useState(() => !PROMO || Date.now() >= Date.parse(PROMO.until));
  const [loaded, setLoaded] = useState(false);
  // The visit it has faded in for (a new visit fades in again; null while closing).
  const [shownFor, setShownFor] = useState<string | null>(null);
  const closingRef = useRef(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const due =
    !!PROMO &&
    !over &&
    sessionReady &&
    !!visit?.venueSlug &&
    PROMO.venues.includes(visit.venueSlug) &&
    closedVisit !== visit.id;
  const open = due && loaded;
  const visitId = visit?.id ?? null;
  const shown = open && visitId !== null && shownFor === visitId;

  // The end time comes while the menu is open: the poster goes away.
  useEffect(() => {
    if (!PROMO || over) return;
    const left = Date.parse(PROMO.until) - Date.now();
    if (left > MAX_TIMER_MS) return;
    const timer = window.setTimeout(() => setOver(true), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [over]);

  // Load and decode the picture first: no empty frame, no picture popping in
  // after the dark backdrop, and nothing at all if it fails to load.
  useEffect(() => {
    if (!due || loaded || !PROMO) return;
    let alive = true;
    const picture = new Image();
    picture.onload = () => {
      const ready = () => {
        if (alive) setLoaded(true);
      };
      if (typeof picture.decode === "function") picture.decode().then(ready, ready);
      else ready();
    };
    picture.src = PROMO.image;
    return () => {
      alive = false;
      picture.onload = null;
    };
  }, [due, loaded]);

  // Fade in once it is on the screen (two frames: the start state is painted first).
  useEffect(() => {
    if (!open || !visitId) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => setShownFor(visitId));
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [open, visitId]);

  // The menu underneath doesn't scroll while the poster is up.
  useEffect(() => {
    if (!open) return;
    const html = document.documentElement;
    const body = document.body;
    const before = [html.style.overflow, body.style.overflow];
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      html.style.overflow = before[0];
      body.style.overflow = before[1];
    };
  }, [open]);

  // Fade out, then gone for this visit (remembered at once: a reload during
  // the fade doesn't bring it back).
  const close = useCallback(() => {
    if (!visit || closingRef.current) return;
    closingRef.current = true;
    const visitId = visit.id;
    storage.set(closedKey, visitId);
    setShownFor(null);
    window.setTimeout(() => {
      closingRef.current = false;
      setClosedVisit(visitId);
    }, FADE_MS);
  }, [closedKey, visit]);

  useEscapeToClose(open, close);

  if (!open || !PROMO) return null;

  return (
    <div
      className={`fixed inset-0 z-[100] flex touch-none items-center justify-center overscroll-contain bg-black/75 px-4 transition-opacity ease-out motion-reduce:transition-none ${
        shown ? "opacity-100" : "opacity-0"
      }`}
      style={{
        paddingTop: "calc(env(safe-area-inset-top) + 56px)",
        paddingBottom: "calc(env(safe-area-inset-bottom) + 24px)",
        transitionDuration: `${FADE_MS}ms`,
      }}
      role="dialog"
      aria-modal="true"
      aria-label={PROMO.alt}
      onClick={close}
      data-promo={PROMO.id}
    >
      <div
        className={`relative inline-block transition-transform ease-out motion-reduce:transition-none ${
          shown ? "scale-100" : "scale-[0.96]"
        }`}
        style={{ transitionDuration: `${FADE_MS + 100}ms` }}
        onClick={(event) => event.stopPropagation()}
      >
        <img
          src={PROMO.image}
          alt={PROMO.alt}
          draggable={false}
          className="block h-auto w-auto select-none rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.6)]"
          style={{
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "calc(100dvh - 96px - env(safe-area-inset-top) - env(safe-area-inset-bottom))",
          }}
        />
        <button
          ref={closeRef}
          type="button"
          aria-label={isCz ? "Zavřít" : "Close"}
          onClick={close}
          className="absolute -top-12 right-0 grid h-10 w-10 place-items-center text-white outline-none transition-opacity active:opacity-60"
        >
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
            <path d="M3 3L19 19M19 3L3 19" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  );
}
