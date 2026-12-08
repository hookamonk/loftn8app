"use client";

import { useCallback, useEffect, useRef } from "react";

type PollingOptions = {
  enabled?: boolean;
  activeMs?: number; // когда вкладка видима + онлайн
  idleMs?: number;   // когда вкладка скрыта или офлайн
  immediate?: boolean;
  jitterMs?: number; // небольшой рандом, чтобы не было "шипов" запросов
  maxBackoffMs?: number; // потолок паузы, пока опрос падает (по умолчанию 60 с)
};

export function usePolling(
  fn: () => Promise<void> | void,
  opts: PollingOptions = {}
) {
  const {
    enabled = true,
    activeMs = 5000,
    idleMs = 15000,
    immediate = true,
    jitterMs = 250,
    maxBackoffMs = 60_000,
  } = opts;

  // Timers outlive the render that set them: they always read the LIVE
  // function and settings, never the ones of the render that scheduled them.
  const fnRef = useRef(fn);
  const settingsRef = useRef({ enabled, activeMs, idleMs, jitterMs, maxBackoffMs });
  useEffect(() => {
    fnRef.current = fn;
    settingsRef.current = { enabled, activeMs, idleMs, jitterMs, maxBackoffMs };
  });

  // True only while the polling effect is mounted and enabled: an unmounted
  // screen never schedules another request.
  const aliveRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const rerunRequestedRef = useRef(false);
  const lastTickAtRef = useRef(0);
  const failuresRef = useRef(0);
  const tickRef = useRef<() => Promise<void>>(async () => {});

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const getNextDelay = useCallback(() => {
    const { activeMs: activeDelay, idleMs: idleDelay, maxBackoffMs: backoffCap } = settingsRef.current;
    const visible = typeof document !== "undefined" ? document.visibilityState === "visible" : true;
    const online = typeof navigator !== "undefined" ? navigator.onLine : true;
    const base = visible && online ? activeDelay : idleDelay;

    // Exponential backoff while the poll keeps failing (e.g. server/network
    // down) so we don't hammer a dead endpoint. Resets on the first success.
    const fails = failuresRef.current;
    if (fails > 0) {
      const factor = 2 ** Math.min(fails, 4);
      // The cap never makes a failing poll faster than a working one.
      return Math.min(Math.max(backoffCap, base), base * factor);
    }

    return base;
  }, []);

  const schedule = useCallback(
    (ms: number) => {
      clear();
      if (!aliveRef.current || !settingsRef.current.enabled) return;
      const jitter = Math.floor(Math.random() * settingsRef.current.jitterMs);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void tickRef.current();
      }, ms + jitter);
    },
    [clear]
  );

  const tick = useCallback(async () => {
    if (!aliveRef.current || !settingsRef.current.enabled) return;
    const now = Date.now();
    const sinceLast = now - lastTickAtRef.current;
    if (sinceLast < 1200) {
      // Too soon after the last refresh: do it right after the pause instead
      // of dropping it — an alert must never wait for the next regular poll.
      if (!inFlightRef.current) schedule(1200 - sinceLast);
      else rerunRequestedRef.current = true;
      return;
    }
    if (inFlightRef.current) {
      rerunRequestedRef.current = true;
      return;
    }

    inFlightRef.current = true;
    lastTickAtRef.current = now;

    try {
      await fnRef.current();
      failuresRef.current = 0;
    } catch {
      // Treat a thrown poll as a transient failure and back off (see getNextDelay).
      failuresRef.current += 1;
    } finally {
      inFlightRef.current = false;

      if (aliveRef.current && settingsRef.current.enabled) {
        if (rerunRequestedRef.current) {
          rerunRequestedRef.current = false;
          schedule(150);
        } else {
          schedule(getNextDelay());
        }
      } else {
        rerunRequestedRef.current = false;
      }
    }
  }, [getNextDelay, schedule]);

  useEffect(() => {
    tickRef.current = tick;
  }, [tick]);

  useEffect(() => {
    if (!enabled) return;

    aliveRef.current = true;
    tickRef.current = tick;

    if (immediate) void tick();
    else schedule(activeMs);

    const onVis = () => {
      // как только вернулись во вкладку — сразу подтянуть
      if (document.visibilityState === "visible") void tick();
    };
    const onFocus = () => void tick();
    const onOnline = () => void tick();

    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);

    return () => {
      aliveRef.current = false;
      clear();
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, activeMs, idleMs, immediate, tick, schedule, clear]);

  return { tick, isRunning: enabled, stop: clear };
}
