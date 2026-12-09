"use client";

import { useEffect } from "react";

/**
 * Close a modal/sheet on the Escape key while it's open. Pair with a backdrop
 * onClick + role="dialog"/aria-modal for consistent, accessible overlays.
 */
export function useEscapeToClose(active: boolean, onClose: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onClose]);
}

// Open overlays right now: the page under them stays still until the last closes.
let scrollLocks = 0;
let bodyOverflow = "";

/** While an overlay is open the page behind it doesn't scroll. */
export function useScrollLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    if (scrollLocks === 0) {
      bodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    scrollLocks += 1;
    return () => {
      scrollLocks -= 1;
      if (scrollLocks === 0) document.body.style.overflow = bodyOverflow;
    };
  }, [active]);
}
