"use client";

import { useEffect, useState } from "react";

/** The keyboard takes at least this much of the screen when it is open. */
const KEYBOARD_MIN_PX = 120;

export type VisibleViewport = { height: number; top: number; keyboard: boolean };

/**
 * The part of the screen the on-screen keyboard leaves visible. iPhone doesn't
 * shrink the page for the keyboard, so a full-screen sheet sized to this keeps
 * its bottom buttons right above the keyboard. Null where the browser can't tell.
 */
export function useVisibleViewport(enabled: boolean): VisibleViewport | null {
  const [box, setBox] = useState<VisibleViewport | null>(null);

  useEffect(() => {
    const viewport = typeof window !== "undefined" ? window.visualViewport : null;
    if (!enabled || !viewport) return;
    const update = () =>
      setBox({
        height: viewport.height,
        top: viewport.offsetTop,
        keyboard: window.innerHeight - viewport.height > KEYBOARD_MIN_PX,
      });
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      setBox(null);
    };
  }, [enabled]);

  return box;
}
