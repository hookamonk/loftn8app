"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isAudioArmed, primeAlerts, type StaffAlertKind } from "@/lib/staffAlerts";
import type { MenuSection } from "@/types";

/*
 * The sound mechanics shared by the waiter's phone (StaffShell) and the
 * station tablets. Which alert sounds, and with which tune, stays with each
 * screen: the rules differ (own actions, bar / hookah halves, cancellations).
 */

/** Two "not accepted" reminders closer than this make one sound. */
export const REMINDER_MERGE_MS = 45_000;
/**
 * A server alert waits for its order / call / bill to be on screen at most
 * this long; if the data can't be fetched this fast, it sounds anyway — an
 * alert must never go unheard.
 */
const SOUND_WAIT_MAX_MS = 3000;
/** How long a heard alert is remembered. */
export const HEARD_TTL_MS = 15 * 60_000;

export type QueuedSound = {
  kind: StaffAlertKind;
  tag: string | undefined;
  table: string | null;
  // HOOKAH plays the hookah tune.
  station: MenuSection | null;
};

/**
 * Server alerts waiting for the refresh that puts their data on screen:
 * `queueSound` holds one, `flushSounds(startedAt)` plays those that a refresh
 * started at `startedAt` has put on screen; a held one plays by itself after
 * SOUND_WAIT_MAX_MS.
 */
export function useQueuedSounds(play: (sound: QueuedSound) => void) {
  const pendingRef = useRef<Array<QueuedSound & { at: number; timer: number }>>([]);

  const queueSound = useCallback(
    (kind: StaffAlertKind, tag: string | undefined, table: string | null, station: MenuSection | null) => {
      if (document.visibilityState !== "visible") return;
      const entry = { kind, tag, table, station, at: Date.now(), timer: 0 };
      entry.timer = window.setTimeout(() => {
        pendingRef.current = pendingRef.current.filter((p) => p !== entry);
        play(entry);
      }, SOUND_WAIT_MAX_MS);
      pendingRef.current.push(entry);
    },
    [play]
  );

  const flushSounds = useCallback(
    (startedAt: number) => {
      const due = pendingRef.current.filter((p) => p.at <= startedAt);
      if (due.length === 0) return;
      pendingRef.current = pendingRef.current.filter((p) => p.at > startedAt);
      for (const p of due) {
        window.clearTimeout(p.timer);
        play(p);
      }
    },
    [play]
  );

  useEffect(
    () => () => {
      for (const p of pendingRef.current) window.clearTimeout(p.timer);
      pendingRef.current = [];
    },
    []
  );

  return { queueSound, flushSounds };
}

/**
 * Sound: on right away where the browser allows it (an installed app on
 * Android), otherwise at the next tap. iPhone switches it off whenever the app
 * goes to the background, so every tap and every return re-arm it. `soundOn`
 * drives the «включить звук» bar, `rearm` is that bar's tap.
 */
export function useArmedSound(initial: boolean | (() => boolean)) {
  const [soundOn, setSoundOn] = useState(initial);

  useEffect(() => {
    const sync = () => setSoundOn(isAudioArmed());
    const prime = () => void primeAlerts().then(sync);
    const onVisible = () => {
      if (document.visibilityState === "visible") prime();
    };
    window.addEventListener("pointerdown", prime);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(sync, 3000);
    // Try right away too: where the browser allows sound without a tap the
    // bar never shows up.
    prime();
    return () => {
      window.removeEventListener("pointerdown", prime);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, []);

  const rearm = useCallback(() => {
    void primeAlerts().then(() => setSoundOn(isAudioArmed()));
  }, []);

  return { soundOn, rearm };
}
