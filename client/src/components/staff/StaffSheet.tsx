"use client";

import type { ReactNode } from "react";
import { useEscapeToClose } from "@/lib/useModalA11y";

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

  return (
    <div
      className={`fixed inset-0 z-[95] flex items-end justify-center${centerOnWide ? " sm:items-center" : ""}`}
      role="dialog"
      aria-modal="true"
    >
      <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={onClose} />

      <div
        className={`relative w-full max-w-md rounded-t-3xl border border-white/10 bg-[#0c0c11] p-4 staff-sheet-bottom${
          panelClassName ? ` ${panelClassName}` : ""
        }`}
      >
        <div className="text-[11px] tracking-[0.18em] text-white/40">СТОЛ {tableCode}</div>
        {children}
      </div>
    </div>
  );
}
