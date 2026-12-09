"use client";

import type { ReactNode } from "react";
import { useEscapeToClose, useScrollLock } from "@/lib/useModalA11y";
import { useVisibleViewport } from "@/lib/useVisibleViewport";

/**
 * The staff bottom sheet: a dimmed backdrop (tap or Escape closes), the panel
 * at the bottom of the screen and «СТОЛ X» on top. Render it only while the
 * sheet is open.
 */
export function StaffSheet({
  tableCode,
  onClose,
  centerOnWide = false,
  panelClassName = "",
  children,
}: {
  tableCode: string;
  onClose: () => void;
  /** On a wide screen (station tablet) the panel sits in the middle. */
  centerOnWide?: boolean;
  /** Extra panel classes, e.g. a max height with scrolling. */
  panelClassName?: string;
  children: ReactNode;
}) {
  useEscapeToClose(true, onClose);
  useScrollLock(true);
  // iPhone doesn't shrink the page for the keyboard: the sheet then sits in
  // what stays visible above it and scrolls, as the order screen does.
  const visible = useVisibleViewport(true);
  const keyboard = visible?.keyboard ? visible : null;

  return (
    <div
      className={`fixed inset-0 z-[95] flex items-end justify-center${centerOnWide ? " sm:items-center" : ""}`}
      style={keyboard ? { top: keyboard.top, height: keyboard.height, bottom: "auto" } : undefined}
      role="dialog"
      aria-modal="true"
    >
      <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={onClose} />

      <div
        className={`relative w-full max-w-md overscroll-contain rounded-t-3xl border border-white/10 bg-[#0c0c11] p-4 staff-sheet-bottom${
          panelClassName ? ` ${panelClassName}` : ""
        }`}
        style={keyboard ? { maxHeight: "100%", overflowY: "auto" } : undefined}
      >
        <div className="text-[11px] tracking-[0.18em] text-white/40">СТОЛ {tableCode}</div>
        {children}
      </div>
    </div>
  );
}
