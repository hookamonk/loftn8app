"use client";

import React, { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";

export type AppLanguage = "en" | "cs";

const LANGUAGE_STORAGE_KEY = "loftn8-language";

type I18nContextValue = {
  ready: boolean;
  lang: AppLanguage;
  isCz: boolean;
  locale: string;
  setLang: (lang: AppLanguage) => void;
  toggleLang: () => void;
};

type I18nActions = Pick<I18nContextValue, "setLang" | "toggleLang">;

const I18nContext = createContext<I18nActions | null>(null);

function resolveInitialLanguage(): AppLanguage {
  // Czech venue: default to Czech, switch to English only for English browsers
  // (or an explicit user choice). The language toggle stays available.
  if (typeof window === "undefined") return "cs";

  try {
    const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored === "en" || stored === "cs") return stored;
  } catch {
    // ignore storage failures
  }

  const browserLang = window.navigator.language.toLowerCase();
  return browserLang.startsWith("en") ? "en" : "cs";
}

// The language lives in a tiny store read with useSyncExternalStore. The
// server renders Czech and not "ready"; every part of a page that is still
// hydrating — even one that hydrates late — sees exactly that, and switches to
// the guest's language right after. Reading it from React state instead made
// late-hydrating parts render English / the real venue over the server's
// Czech / placeholder text (React error #418, the page re-rendered from scratch).
let clientLang: AppLanguage | null = null;
const listeners = new Set<() => void>();

function getClientLang(): AppLanguage {
  if (clientLang === null) clientLang = resolveInitialLanguage();
  return clientLang;
}
const getServerLang = (): AppLanguage => "cs";
const getClientReady = () => true;
const getServerReady = () => false;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setClientLang(next: AppLanguage) {
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
  } catch {
    // ignore storage failures
  }
  if (getClientLang() === next) return;
  clientLang = next;
  listeners.forEach((listener) => listener());
}

const actions: I18nActions = {
  setLang: setClientLang,
  toggleLang: () => setClientLang(getClientLang() === "cs" ? "en" : "cs"),
};

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const lang = useSyncExternalStore(subscribe, getClientLang, getServerLang);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = lang === "cs" ? "cs" : "en";
    }
  }, [lang]);

  return <I18nContext.Provider value={actions}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  const lang = useSyncExternalStore(subscribe, getClientLang, getServerLang);
  const ready = useSyncExternalStore(subscribe, getClientReady, getServerReady);

  return useMemo<I18nContextValue>(
    () => ({
      ready,
      lang,
      isCz: lang === "cs",
      locale: lang === "cs" ? "cs-CZ" : "en-US",
      setLang: ctx.setLang,
      toggleLang: ctx.toggleLang,
    }),
    [ready, lang, ctx]
  );
}
