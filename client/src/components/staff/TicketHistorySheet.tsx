"use client";

import { useEffect, useState } from "react";
import { isNoShift, listTickets, type StationTicket } from "@/lib/staffApi";
import { STATION_LABEL, isBeingMade, waitsForAccept } from "@/lib/staffRoles";
import { clock } from "@/lib/shiftReportFormat";
import { useEscapeToClose } from "@/lib/useModalA11y";
import { dishName } from "@/components/staff/TicketCard";

/**
 * «История» of a station (kitchen, bar, hookahs): every order it got this
 * shift, newest first — when it came, the table, what, and what became of it.
 * Read-only; opens over the screen, loads fresh each time.
 */
export function TicketHistorySheet({
  onClose,
  large = false,
  czechNames = false,
  showStation = false,
}: {
  onClose: () => void;
  /** The station tablet: bigger type, centred. */
  large?: boolean;
  /** The kitchen reads dish names in Czech. */
  czechNames?: boolean;
  /** The bar tablet (drinks and hookahs): say which one. */
  showStation?: boolean;
}) {
  const [tickets, setTickets] = useState<StationTicket[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEscapeToClose(true, onClose);

  useEffect(() => {
    let alive = true;
    void listTickets("history", { fresh: true }).then((r) => {
      if (!alive) return;
      if (r.ok) setTickets(r.data.tickets);
      else setErr(isNoShift(r) ? "Смена не открыта" : r.error);
    });
    return () => {
      alive = false;
    };
  }, []);

  const dish = (line: { name: string; nameCs?: string | null }) => dishName(line, czechNames);
  const text = large ? "text-base" : "text-sm";
  const small = large ? "text-sm" : "text-xs";

  return (
    <div className="fixed inset-0 z-[95] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label="История смены">
      <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div
        className={`relative flex max-h-[88dvh] w-full flex-col rounded-t-3xl border border-white/10 bg-[#0c0c11] staff-sheet-bottom sm:rounded-3xl ${
          large ? "max-w-2xl" : "max-w-md"
        }`}
      >
        <div className="flex items-center justify-between gap-3 px-4 pb-2 pt-4">
          <div>
            <div className={`font-semibold text-white ${large ? "text-xl" : "text-base"}`}>История смены</div>
            {tickets ? <div className={`text-white/45 ${small}`}>Заказов: {tickets.length}</div> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className={`shrink-0 rounded-xl border border-white/10 bg-white/5 px-4 font-semibold text-white/80 ${large ? "h-12 text-base" : "h-9 text-sm"}`}
          >
            Закрыть
          </button>
        </div>

        <div className="flex-1 overflow-y-auto overscroll-contain px-4 pb-4">
          {err ? <div className={`rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-red-200 ${text}`}>{err}</div> : null}
          {!tickets && !err ? <div className={`py-10 text-center text-white/45 ${text}`}>Загрузка…</div> : null}
          {tickets && tickets.length === 0 ? (
            <div className={`py-10 text-center text-white/45 ${text}`}>За смену заказов ещё не было</div>
          ) : null}

          <div className="space-y-2">
            {tickets?.map((ticket) => {
              const outcome =
                ticket.status === "SERVED"
                  ? { label: `✓ готово ${clock(ticket.servedAt ?? ticket.readyAt)}`, className: "text-emerald-300" }
                  : ticket.status === "CANCELLED"
                    ? { label: `отменён ${clock(ticket.cancelledAt)}`, className: "text-white/45" }
                    : waitsForAccept(ticket)
                      ? { label: "не принят", className: "text-red-200" }
                      : isBeingMade(ticket)
                        ? { label: "готовится", className: "text-amber-200" }
                        : { label: "", className: "" };
              const heads = ticket.items.filter((line) => !line.parentItemId);
              return (
                <div
                  key={ticket.id}
                  data-history-ticket={ticket.id}
                  className={`rounded-2xl border border-white/10 bg-white/[0.04] px-3 py-2.5 ${ticket.status === "CANCELLED" ? "opacity-60" : ""}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-semibold text-white ${text}`}>
                      <span className="tabular-nums text-white/60">{clock(ticket.createdAt)}</span>
                      <span>Стол {ticket.table.code}</span>
                      {showStation ? (
                        <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white/70">
                          {STATION_LABEL[ticket.station]}
                        </span>
                      ) : null}
                    </div>
                    <span className={`shrink-0 font-semibold tabular-nums ${small} ${outcome.className}`}>{outcome.label}</span>
                  </div>

                  {ticket.comment ? (
                    <div className={`mt-1 font-medium text-amber-200 ${small}`}>К заказу: {ticket.comment}</div>
                  ) : null}

                  <div className={`mt-1 space-y-0.5 ${text}`}>
                    {heads.map((line) => (
                      <div key={line.id} className={ticket.status === "CANCELLED" ? "line-through" : ""}>
                        <div className="text-white/90">
                          <span className="font-semibold tabular-nums">{line.qty} ×</span> {dish(line)}
                          {line.portion ? <span className="text-white/50"> · {line.portion}</span> : null}
                        </div>
                        {line.comment ? <div className={`text-amber-200 ${small}`}>{line.comment}</div> : null}
                        {ticket.items
                          .filter((pick) => pick.parentItemId === line.id)
                          .map((pick) => (
                            <div key={pick.id} className={`pl-4 text-emerald-200/90 ${small}`}>
                              + {pick.qty} × {dish(pick)}
                              {pick.comment ? <span className="text-amber-200"> · {pick.comment}</span> : null}
                            </div>
                          ))}
                      </div>
                    ))}
                    {ticket.cancellations.map((line) => (
                      <div key={line.id} className={`text-red-200/80 ${small}`}>
                        <span className="line-through">
                          {line.qty} × {dish(line)}
                        </span>{" "}
                        — отменено{line.reason ? `: ${line.reason}` : ""}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
