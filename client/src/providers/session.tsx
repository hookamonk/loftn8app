"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { storage } from "@/lib/storage";
import { api } from "@/lib/api";
import { sleep } from "@/lib/http";
import { setVenueSlug, VENUE_CHANGE_EVENT } from "@/lib/venue";
import { markVisitEnded, type VisitEnded } from "@/lib/guestFlow";

type GuestSessionMeResponse =
  | {
      ok: true;
      session: {
        id: string;
        table: { id: number; code: string; label: string | null };
        venue?: { id: number | null; slug: string | null; name: string | null } | null;
        shift: { id: string; status: string; openedAt: string; closedAt: string | null } | null;
        startedAt: string;
      };
    }
  | {
      ok: false;
      session: null;
      expired?: boolean;
    };

type SessionState = {
  tableCode: string | null;
  setTableCode: (code: string | null) => void;
  clearSession: (opts?: { redirect?: boolean; visitEnded?: VisitEnded }) => void;
  sessionReady: boolean;
  sessionError: string | null;
  restoreSession: () => Promise<void>;
};

const Ctx = createContext<SessionState | null>(null);

const TABLE_KEY = "tableCode";
const SESSION_WATCHDOG_MS = 10000;
// /guest/me gave no answer: ask again after 2 s, 4 s, 8 s … at most this.
const RESTORE_RETRY_MAX_MS = 30_000;

function isGuestProtectedPath(pathname: string) {
  return pathname === "/menu" || pathname === "/cart" || pathname === "/call" || pathname === "/profile";
}

/**
 * A QR / table link is being opened (`/b/<venue>/t/<table>`, `/t/<table>`,
 * `/<venue>/tables/<table>`, `/?table=<table>`). That page opens the table
 * itself; restoring what the phone remembers from an older visit at the same
 * moment would race it and could land the guest in another venue.
 */
function isTableEntryUrl() {
  if (typeof window === "undefined") return false;
  const path = window.location.pathname;
  if (/^\/t\/[^/]+\/?$/.test(path)) return true;
  if (/^\/b\/[^/]+\/t\/[^/]+\/?$/.test(path)) return true;
  if (/^\/[^/]+\/tables\/[^/]+\/?$/.test(path)) return true;
  return path === "/" && new URLSearchParams(window.location.search).has("table");
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [tableCode, _setTableCode] = useState<string | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const restoreInFlightRef = useRef(false);
  // No answer from /guest/me (Wi-Fi gone, timeout, server down) says nothing
  // about the visit: the table is kept and the restore is tried again later.
  const restoreRetryTimerRef = useRef<number | null>(null);
  const restoreFailuresRef = useRef(0);
  const restoreRef = useRef<() => Promise<void>>(async () => {});
  // The functions below are handed out once and called long after the render
  // that made them (after a payment, from a poll): they read the CURRENT page
  // and table from here, never the ones of an old render.
  const pathnameRef = useRef(pathname);
  const tableCodeRef = useRef(tableCode);
  useEffect(() => {
    pathnameRef.current = pathname;
    tableCodeRef.current = tableCode;
  }, [pathname, tableCode]);

  const setTableCode = useCallback((code: string | null) => {
    tableCodeRef.current = code;
    _setTableCode(code);
    setSessionReady(false);
    setSessionError(null);
    if (code) storage.set(TABLE_KEY, code);
    else storage.del(TABLE_KEY);
  }, []);

  const clearSession = useCallback(
    (opts?: { redirect?: boolean; visitEnded?: VisitEnded }) => {
      tableCodeRef.current = null;
      _setTableCode(null);
      setSessionReady(false);
      setSessionError("No table selected");
      storage.del(TABLE_KEY);

      if (opts?.redirect && isGuestProtectedPath(pathnameRef.current)) {
        // The home screen thanks the guest instead of a bare "scan the QR".
        if (opts.visitEnded) markVisitEnded(opts.visitEnded);
        router.replace("/");
      }
    },
    [router]
  );

  const restoreSession = useCallback(async () => {
    if (restoreInFlightRef.current) return;
    restoreInFlightRef.current = true;

    try {
      setSessionError(null);

      const savedCode = storage.get(TABLE_KEY, null as string | null);
      if (savedCode && savedCode !== tableCodeRef.current) {
        tableCodeRef.current = savedCode;
        _setTableCode(savedCode);
      }

      // 1) пробуем использовать существующую guest session
      //    (one retry if the network failed — never re-open a table instead)
      let guestSession: GuestSessionMeResponse | null = null;
      try {
        guestSession = await api<GuestSessionMeResponse>("/guest/me");
      } catch {
        await sleep(1500);
        guestSession = await api<GuestSessionMeResponse>("/guest/me").catch(() => null);
      }

      // Still no answer (timeout / network / server error): NOT "no live
      // session". The remembered table stays (the screen keeps «Restoring…»
      // or what it shows) and the restore runs again shortly, or at once when
      // the phone is back online / the app comes back to the screen.
      const rememberedCode = savedCode ?? tableCodeRef.current;
      if (!guestSession && rememberedCode) {
        restoreFailuresRef.current += 1;
        const delay = Math.min(RESTORE_RETRY_MAX_MS, 2000 * 2 ** Math.min(restoreFailuresRef.current - 1, 4));
        if (restoreRetryTimerRef.current !== null) window.clearTimeout(restoreRetryTimerRef.current);
        restoreRetryTimerRef.current = window.setTimeout(() => {
          restoreRetryTimerRef.current = null;
          void restoreRef.current();
        }, delay);
        return;
      }

      // A real answer: no more retries pending.
      restoreFailuresRef.current = 0;
      if (restoreRetryTimerRef.current !== null) {
        window.clearTimeout(restoreRetryTimerRef.current);
        restoreRetryTimerRef.current = null;
      }

      if (guestSession) {
        if (guestSession.ok && guestSession.session) {
          const actualCode = guestSession.session.table.code;
          const actualVenueSlug = guestSession.session.venue?.slug;
          if (actualVenueSlug) {
            setVenueSlug(actualVenueSlug);
          }
          if (actualCode && actualCode !== tableCodeRef.current) {
            tableCodeRef.current = actualCode;
            _setTableCode(actualCode);
            storage.set(TABLE_KEY, actualCode);
          }
          setSessionReady(true);
          return;
        }
        if (guestSession.expired) {
          clearSession({ redirect: true, visitEnded: "ended" });
          return;
        }
      }

      // 2) No live session on this phone: the visit is over. A table code
      //    remembered from it is NOT re-opened silently (that sat guests at
      //    an old table, even in another venue) — the guest scans the QR.
      const code = savedCode ?? tableCodeRef.current;
      if (code) {
        storage.del(TABLE_KEY);
        tableCodeRef.current = null;
        _setTableCode(null);
      }
      setSessionError("No table selected");

      setSessionReady(false);
    } finally {
      restoreInFlightRef.current = false;
    }
  }, [clearSession]);

  useEffect(() => {
    restoreRef.current = restoreSession;
  }, [restoreSession]);

  // A restore waiting for its retry: back online / back on screen → now.
  useEffect(() => {
    const retryNow = () => {
      if (restoreRetryTimerRef.current === null) return;
      window.clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
      void restoreRef.current();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retryNow();
    };
    window.addEventListener("online", retryNow);
    window.addEventListener("focus", retryNow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", retryNow);
      window.removeEventListener("focus", retryNow);
      document.removeEventListener("visibilitychange", onVisible);
      if (restoreRetryTimerRef.current !== null) {
        window.clearTimeout(restoreRetryTimerRef.current);
        restoreRetryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // Opening a table link: that page opens the table and restores the
    // session itself — don't bring back an older visit in parallel.
    if (isTableEntryUrl()) return;
    const savedCode = storage.get(TABLE_KEY, null as string | null);
    if (savedCode) {
      tableCodeRef.current = savedCode;
      _setTableCode(savedCode);
    }
    void restoreSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!tableCode) return;
    if (sessionReady) return;
    if (restoreInFlightRef.current) return;
    void restoreSession();
  }, [tableCode, sessionReady, restoreSession]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const onVenueChange = (event: Event) => {
      const detail = (event as CustomEvent<{ prevSlug?: string | null; slug?: string | null }>).detail;
      const prevSlug = detail?.prevSlug ?? null;
      const nextSlug = detail?.slug ?? null;

      if (prevSlug && nextSlug && prevSlug !== nextSlug) {
        clearSession();
      }
    };

    window.addEventListener(VENUE_CHANGE_EVENT, onVenueChange as EventListener);
    return () => window.removeEventListener(VENUE_CHANGE_EVENT, onVenueChange as EventListener);
  }, [clearSession]);

  useEffect(() => {
    if (!isGuestProtectedPath(pathname)) return;
    if (!tableCode) return;

    let stopped = false;

    const checkSession = async () => {
      try {
        const guestSession = await api<GuestSessionMeResponse>("/guest/me");
        if (stopped) return;

        if (!guestSession.ok || !guestSession.session) {
          clearSession({ redirect: true, visitEnded: guestSession.expired ? "ended" : undefined });
        }
      } catch {
        // ignore transient request failures here
      }
    };

    void checkSession();
    // Only poll while the tab is actually visible — no point burning battery /
    // data checking the session every few seconds in a backgrounded tab.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void checkSession();
    }, SESSION_WATCHDOG_MS);

    const onVisible = () => {
      if (document.visibilityState === "visible") void checkSession();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [pathname, tableCode, clearSession]);

  const value = useMemo(
    () => ({
      tableCode,
      setTableCode,
      clearSession,
      sessionReady,
      sessionError,
      restoreSession,
    }),
    [tableCode, setTableCode, clearSession, sessionReady, sessionError, restoreSession]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useSession must be used within SessionProvider");
  return ctx;
}
