"use client";

import type { AdminCashbackVenue, AdminRange } from "@/lib/staffApi";

/** Pieces shared by the admin screens. */

/**
 * The venue that runs the app: the menu editor and a guest's cashback open on
 * it — not on the admin account's own venue (createAdmin puts it on Žižkov).
 */
export const MAIN_ADMIN_VENUE: AdminCashbackVenue = "nekazanka";

export const ADMIN_RANGES: Array<{ key: AdminRange; label: string }> = [
  { key: "today", label: "День" },
  { key: "week", label: "Неделя" },
  { key: "month", label: "Месяц" },
  { key: "all", label: "Всё время" },
];

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ key: T; label: string }>;
  onChange: (key: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((o) => {
        const active = o.key === value;
        return (
          <button
            key={o.key}
            onClick={() => onChange(o.key)}
            className={[
              "rounded-2xl border px-4 py-2 text-sm font-semibold transition",
              active
                ? "border-white/20 bg-white text-black"
                : "border-white/10 bg-white/5 text-white/70 hover:bg-white/10 hover:text-white",
            ].join(" ")}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
