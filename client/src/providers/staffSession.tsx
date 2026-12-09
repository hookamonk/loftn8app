"use client";

import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useCallback,
} from "react";
import { STAFF_VENUE_CHANGE_EVENT } from "@/lib/venue";

export type StaffRole = "WAITER" | "HOOKAH" | "MANAGER" | "ADMIN" | "KITCHEN" | "BAR" | "HOOKAH_ZONE";

export type StaffSession = {
  id: string;
  role: StaffRole;
  venueId: number;
  venueSlug?: string;
  venueName?: string;
  username: string;
};

type CtxType = {
  staff: StaffSession | null;
  setStaff: (s: StaffSession | null) => void;
  clear: () => void;
};

const Ctx = createContext<CtxType | null>(null);

const KEY = "staff_session_v1";

export function StaffSessionProvider({ children }: { children: React.ReactNode }) {
  const [staff, setStaffState] = useState<StaffSession | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the saved login is read after mount (the server render has no storage)
      if (raw) setStaffState(JSON.parse(raw));
    } catch {
      // unreadable: signed out
    }
  }, []);

  const setStaff = useCallback((s: StaffSession | null) => {
    setStaffState(s);
    try {
      if (!s) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      // ignore
    }
  }, []);

  const clear = useCallback(() => {
    setStaff(null);
  }, [setStaff]);

  // One browser holds one staff login (the session cookie is shared by every
  // tab). When another tab signs in to a different account or signs out, this
  // tab reloads, so a screen titled «Кухня» can never show another account's
  // orders.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onStorage = (event: StorageEvent) => {
      if (event.key !== KEY) return;
      let nextId: string | null = null;
      try {
        nextId = event.newValue ? (JSON.parse(event.newValue) as StaffSession).id : null;
      } catch {
        nextId = null;
      }
      let currentId: string | null = null;
      try {
        const raw = event.oldValue;
        currentId = raw ? (JSON.parse(raw) as StaffSession).id : null;
      } catch {
        currentId = null;
      }
      if (nextId !== currentId) window.location.reload();
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const onVenueChange = (event: Event) => {
      const detail = (event as CustomEvent<{ prevSlug?: string | null; slug?: string | null }>).detail;
      const prevSlug = detail?.prevSlug ?? null;
      const nextSlug = detail?.slug ?? null;

      if (prevSlug && nextSlug && prevSlug !== nextSlug) {
        setStaff(null);
      }
    };

    window.addEventListener(STAFF_VENUE_CHANGE_EVENT, onVenueChange as EventListener);
    return () =>
      window.removeEventListener(STAFF_VENUE_CHANGE_EVENT, onVenueChange as EventListener);
  }, [setStaff]);

  const value = useMemo(() => ({ staff, setStaff, clear }), [staff, setStaff, clear]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStaffSession() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useStaffSession must be used within StaffSessionProvider");
  return ctx;
} 
