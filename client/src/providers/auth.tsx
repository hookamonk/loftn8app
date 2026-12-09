"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, GUEST_AUTH_LOST_EVENT } from "@/lib/api";
import { rebindGuestPush } from "@/lib/guestPush";
import { useI18n } from "@/providers/i18n";
import type { AuthMeResponse } from "@/types";

type AuthState = {
  /** No answer from /auth/guest/me yet: whether the guest is signed in is unknown. */
  loading: boolean;
  me: AuthMeResponse;
  refresh: () => Promise<void>;
  setAuthenticated: (me: AuthMeResponse) => void;
};

const Ctx = createContext<AuthState | null>(null);

// /auth/guest/me gave no answer: ask again after 2 s, 4 s, 8 s … at most this.
const RETRY_MAX_MS = 30_000;
// Several requests refused at once (AUTH_REQUIRED) ask /auth/guest/me once.
const AUTH_LOST_COOLDOWN_MS = 5000;

/** Guest screens only: the staff app never mounts it (see AppProvider). */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { lang } = useI18n();
  const [loading, setLoading] = useState(true);
  const [me, setMe] = useState<AuthMeResponse>({ authenticated: false });
  const inFlightRef = useRef<Promise<void> | null>(null);
  // A sign-in / sign-out on this device is newer than any answer still on its
  // way: an older /me answer must not undo it.
  const seqRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const failuresRef = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return inFlightRef.current;

    const seq = seqRef.current;
    const run = (async () => {
      try {
        const data = await api<AuthMeResponse>("/auth/guest/me");
        failuresRef.current = 0;
        clearRetry();
        if (seq !== seqRef.current) return;
        setMe(data);
        setLoading(false);
      } catch {
        // No answer (network, timeout, server error) says nothing about the
        // account: the guest stays as known, and it is asked again shortly.
        // Only a real «not signed in» answer signs the guest out.
        if (seq !== seqRef.current) return;
        failuresRef.current += 1;
        const delay = Math.min(RETRY_MAX_MS, 2000 * 2 ** Math.min(failuresRef.current - 1, 4));
        clearRetry();
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = null;
          void refreshRef.current();
        }, delay);
      } finally {
        inFlightRef.current = null;
      }
    })();

    inFlightRef.current = run;
    return run;
  }, [clearRetry]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A retry waiting: back online / back on screen → now.
  useEffect(() => {
    const retryNow = () => {
      if (retryTimerRef.current === null) return;
      clearRetry();
      void refreshRef.current();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retryNow();
    };
    window.addEventListener("online", retryNow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", retryNow);
      document.removeEventListener("visibilitychange", onVisible);
      clearRetry();
    };
  }, [clearRetry]);

  // A guest request was refused as signed out (the account cookie went bad, e.g.
  // the password was changed on another device): ask who is signed in, so the
  // screens show «sign in» instead of failing. Only while the guest is believed
  // signed in, and at most once per AUTH_LOST_COOLDOWN_MS: no storm, no loop
  // (/auth/guest/me itself never answers AUTH_REQUIRED).
  const signedInRef = useRef(false);
  useEffect(() => {
    signedInRef.current = me.authenticated;
  }, [me.authenticated]);
  useEffect(() => {
    let lastAt = 0;
    const onAuthLost = () => {
      if (!signedInRef.current) return;
      const now = Date.now();
      if (now - lastAt < AUTH_LOST_COOLDOWN_MS) return;
      lastAt = now;
      void refreshRef.current();
    };
    window.addEventListener(GUEST_AUTH_LOST_EVENT, onAuthLost);
    return () => window.removeEventListener(GUEST_AUTH_LOST_EVENT, onAuthLost);
  }, []);

  // Signed-in guest who already allowed notifications: keep this device bound
  // to the account (and to the current language) on every app open. Silent.
  useEffect(() => {
    if (!me.authenticated) return;
    void rebindGuestPush(lang);
  }, [me.authenticated, lang]);

  const setAuthenticated = useCallback(
    (next: AuthMeResponse) => {
      seqRef.current += 1;
      failuresRef.current = 0;
      clearRetry();
      setMe(next);
      setLoading(false);
    },
    [clearRetry]
  );

  const value = useMemo(() => ({ loading, me, refresh, setAuthenticated }), [loading, me, refresh, setAuthenticated]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
