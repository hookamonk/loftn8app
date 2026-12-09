"use client";

import { useCallback, useState } from "react";

/**
 * Choosing lines of a bill (and how many of each): the manager's «Выбрать
 * позиции» and «Часть позиций» in «Рассчитать».
 */

/** orderItemId → how many of it are chosen. */
export type LinePicks = Record<string, number>;

export function useLinePicks() {
  const [picked, setPicked] = useState<LinePicks>({});
  // A tap on a line: all of it, or none.
  const toggle = useCallback(
    (orderItemId: string, qty: number) =>
      setPicked((current) => {
        const next = { ...current };
        if (next[orderItemId]) delete next[orderItemId];
        else next[orderItemId] = qty;
        return next;
      }),
    []
  );
  const setQty = useCallback(
    (orderItemId: string, qty: number) => setPicked((current) => ({ ...current, [orderItemId]: qty })),
    []
  );
  const clear = useCallback(() => setPicked({}), []);
  return { picked, toggle, setQty, clear };
}

/** The tick box of a line. */
export function PickBox({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={[
        "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md border text-[12px] font-bold",
        on ? "border-white bg-white text-black" : "border-white/30",
      ].join(" ")}
    >
      {on ? "✓" : ""}
    </span>
  );
}

/** «− 2 из 3 +». `large`: a sheet's own row instead of a line's. */
export function QtyStepper({
  value,
  max,
  onChange,
  large = false,
}: {
  value: number;
  max: number;
  onChange: (value: number) => void;
  large?: boolean;
}) {
  const button = large
    ? "grid h-9 w-9 place-items-center rounded-lg bg-white/5 text-lg text-white disabled:opacity-30"
    : "grid h-7 w-7 place-items-center rounded-lg bg-white/10 text-white disabled:opacity-30";
  return (
    // Inside a tappable line: the stepper's taps don't toggle the line.
    <div
      className={
        large
          ? "flex h-11 items-center gap-1 rounded-xl border border-white/10 bg-black/30 px-1"
          : "mt-1.5 flex items-center gap-1.5"
      }
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        aria-label="Меньше"
        disabled={value <= 1}
        onClick={() => onChange(Math.max(1, value - 1))}
        className={button}
      >
        −
      </button>
      <span
        className={
          large
            ? "w-16 text-center text-sm font-semibold text-white tabular-nums"
            : "w-14 text-center text-xs font-semibold tabular-nums"
        }
      >
        {value} из {max}
      </span>
      <button
        type="button"
        aria-label="Больше"
        disabled={value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
        className={button}
      >
        +
      </button>
    </div>
  );
}
