"use client";

import type { StationTicket } from "@/lib/staffApi";
import { STATION_LABEL, isBeingMade, waitsForAccept } from "@/lib/staffRoles";
import { clock } from "@/lib/shiftReportFormat";

/**
 * One station ticket: table, what to make, how long it has been waiting and
 * the single next action. Used on the station iPads (size "lg") and on the
 * waiter / hookah / manager phones.
 */

type TicketCardAction = {
  label: string;
  tone: "primary" | "accent";
  busy?: boolean;
  onClick: () => void;
};

type Line = StationTicket["items"][number];

const STATUS_CHIP: Record<StationTicket["status"], { label: string; className: string }> = {
  NEW: { label: "Не принят", className: "bg-red-500/20 text-red-100" },
  ACCEPTED: { label: "Готовится", className: "bg-white/10 text-white/75" },
  SERVED: { label: "Готово", className: "bg-emerald-500/20 text-emerald-200" },
  CANCELLED: { label: "Отменён", className: "bg-white/8 text-white/50" },
};

function minutesSince(iso: string | null, now: number) {
  if (!iso) return 0;
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60000));
}

/** The kitchen reads dish names in Czech (falls back to the menu name). */
export function dishName(line: { name: string; nameCs?: string | null }, czech: boolean) {
  return (czech && line.nameCs) || line.name;
}

/** Waiting time shown on the card, counted from the moment that matters now. */
function waitLabel(ticket: StationTicket, now: number) {
  if (ticket.status === "SERVED") return clock(ticket.servedAt);
  if (ticket.status === "CANCELLED") return clock(ticket.cancelledAt);
  const mins = minutesSince(ticket.createdAt, now);
  return mins < 1 ? "сейчас" : `${mins} мин`;
}

/**
 * Busy hours: the station said when it will be ready. Shown only while the
 * order is being made and only if a time was set — a normal day shows nothing.
 */
function etaInfo(ticket: StationTicket, now: number) {
  if (!ticket.etaAt || (ticket.status !== "NEW" && ticket.status !== "ACCEPTED")) return null;
  const at = new Date(ticket.etaAt).getTime();
  const left = at - now;
  if (left > 0) {
    return { late: false, label: `Выдача через ${Math.max(1, Math.ceil(left / 60000))} мин · к ${clock(ticket.etaAt)}` };
  }
  const over = Math.floor(-left / 60000);
  return { late: true, label: over < 1 ? `Выдача сейчас · ${clock(ticket.etaAt)}` : `Опаздывает на ${over} мин · было к ${clock(ticket.etaAt)}` };
}

function borderFor(ticket: StationTicket, now: number) {
  if (waitsForAccept(ticket)) return "border-red-500/60";
  if (ticket.status === "SERVED") return "border-emerald-400/50";
  // With a promised time the card turns red only once that time has passed.
  const eta = etaInfo(ticket, now);
  if (eta) return eta.late ? "border-red-500/40" : "border-amber-400/40";
  if (isBeingMade(ticket)) {
    const mins = minutesSince(ticket.createdAt, now);
    if (mins >= 20) return "border-red-500/40";
    if (mins >= 10) return "border-amber-400/40";
  }
  return "border-white/10";
}

export function TicketCard({
  ticket,
  now,
  size = "md",
  showStation = false,
  showStatus = false,
  action,
  onCancelLine,
  onEta,
  czechNames = false,
  onItemReady,
  itemBusyId = null,
  readySince = null,
}: {
  ticket: StationTicket;
  now: number;
  size?: "md" | "lg";
  showStation?: boolean;
  /** Info-only cards (no action for this account) say where the ticket is. */
  showStatus?: boolean;
  action?: TicketCardAction | null;
  /** Manager: take a line off the order. */
  onCancelLine?: (line: Line) => void;
  /** Whoever prepares it: set / change the ready time (busy hours). */
  onEta?: () => void;
  /** Kitchen tablet: dish names in Czech (falls back to the menu name). */
  czechNames?: boolean;
  /** «По готовности»: «Готово» on each dish still cooking. */
  onItemReady?: (line: Line) => void;
  itemBusyId?: string | null;
  /** «Готово · несите» of a «по готовности» ticket: only the dishes ready since then. */
  readySince?: string | null;
}) {
  const dish = (line: { name: string; nameCs?: string | null }) => dishName(line, czechNames);
  const byReadiness = !!ticket.byReadiness;
  // Dishes, not lines: a sushi set with the sushi picked for it is one dish.
  const dishes = ticket.items.filter((line) => !line.parentItemId);
  const readyCount = dishes.filter((line) => line.readyAt).length;
  const since = byReadiness && readySince ? new Date(readySince).getTime() : null;
  const readyOnly = since !== null;
  const lines =
    since !== null ? ticket.items.filter((line) => line.readyAt && new Date(line.readyAt).getTime() >= since) : ticket.items;
  // A set's picks ride under it as «+» lines; a pick whose set isn't shown stands alone.
  const shownIds = new Set(lines.map((line) => line.id));
  const picksOf = new Map<string, Line[]>();
  for (const line of lines) {
    if (line.parentItemId && shownIds.has(line.parentItemId)) {
      picksOf.set(line.parentItemId, [...(picksOf.get(line.parentItemId) ?? []), line]);
    }
  }
  const heads = lines.filter((line) => !line.parentItemId || !shownIds.has(line.parentItemId));
  const canMarkLines =
    !!onItemReady && byReadiness && (ticket.status === "NEW" || ticket.status === "ACCEPTED");
  const lg = size === "lg";
  const cancelled = ticket.status === "CANCELLED";
  // A new bar / hookah ticket is already being made (no «Принять» there).
  const chip = isBeingMade(ticket) ? STATUS_CHIP.ACCEPTED : STATUS_CHIP[ticket.status];
  const eta = etaInfo(ticket, now);
  const canSetEta = !!onEta && (ticket.status === "NEW" || ticket.status === "ACCEPTED");

  return (
    <div
      data-ticket={ticket.id}
      className={[
        "flex flex-col rounded-3xl border bg-white/[0.05] p-3.5",
        borderFor(ticket, now),
        cancelled ? "opacity-60" : "",
      ].join(" ")}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className={`font-bold text-white ${lg ? "text-2xl" : "text-lg"}`}>Стол {ticket.table.code}</span>
          {showStation ? (
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white/75">
              {STATION_LABEL[ticket.station]}
            </span>
          ) : null}
          {ticket.isAddon && !cancelled ? (
            <span className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[11px] font-semibold text-sky-200">
              Дозаказ
            </span>
          ) : null}
          {byReadiness && !cancelled ? (
            <span
              className={`rounded-full bg-violet-500/25 px-2 py-0.5 font-semibold text-violet-100 ${lg ? "text-xs" : "text-[11px]"}`}
            >
              {readyOnly ? `Готово ${readyCount} из ${dishes.length}` : "По готовности"}
            </span>
          ) : null}
          {showStatus || cancelled ? (
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${chip.className}`}>{chip.label}</span>
          ) : null}
        </div>
        <span
          className={[
            "shrink-0 rounded-full px-2 py-0.5 font-semibold tabular-nums",
            lg ? "text-sm" : "text-[11px]",
            waitsForAccept(ticket) ? "animate-pulse bg-red-500/25 text-red-100" : "bg-white/10 text-white/65",
          ].join(" ")}
        >
          {waitLabel(ticket, now)}
        </span>
      </div>

      {eta ? (
        <div
          className={[
            "mt-2 rounded-xl px-2.5 py-1.5 font-semibold tabular-nums",
            lg ? "text-base" : "text-xs",
            eta.late ? "bg-red-500/15 text-red-200" : "bg-amber-400/15 text-amber-100",
          ].join(" ")}
        >
          ⏱ {eta.label}
        </div>
      ) : null}

      {/* The waiter's comment to the whole order. */}
      {ticket.comment ? (
        <div
          className={[
            "mt-2 rounded-xl border border-amber-300/25 bg-amber-400/10 px-2.5 py-1.5 font-semibold text-amber-200",
            lg ? "text-base" : "text-xs",
          ].join(" ")}
        >
          <span className="text-amber-200/60">К заказу: </span>
          {ticket.comment}
        </div>
      ) : null}

      <div className={`mt-2.5 space-y-1.5 ${lg ? "text-lg" : "text-sm"}`}>
        {heads.map((line) => (
          <div key={line.id}>
            <div className="flex items-start justify-between gap-2">
              <div className={`min-w-0 ${cancelled ? "line-through" : ""} ${byReadiness && line.readyAt && !readyOnly ? "opacity-55" : ""}`}>
                <div className="text-white">
                  {line.parentItemId ? "+ " : ""}
                  <span className="font-bold tabular-nums">{line.qty} ×</span> {dish(line)}
                  {line.portion ? <span className="font-semibold text-white/60"> · {line.portion}</span> : null}
                </div>
                {line.comment ? (
                  <div className={`${lg ? "text-base" : "text-xs"} font-medium text-amber-200`}>{line.comment}</div>
                ) : null}
              </div>
              {/* «По готовности»: each dish says where it is, or the kitchen marks it ready. */}
              {byReadiness && !cancelled && !readyOnly ? (
                line.readyAt ? (
                  <span className={`shrink-0 font-semibold text-emerald-300 ${lg ? "text-sm" : "text-[11px]"}`}>
                    ✓ готово {clock(line.readyAt)}
                  </span>
                ) : canMarkLines ? (
                  <button
                    type="button"
                    disabled={itemBusyId === line.id}
                    onClick={() => onItemReady!(line)}
                    className={[
                      "shrink-0 rounded-xl bg-emerald-400 font-semibold text-black transition active:scale-[0.98] disabled:opacity-50",
                      lg ? "h-11 px-4 text-base" : "h-8 px-3 text-xs",
                    ].join(" ")}
                  >
                    {itemBusyId === line.id ? "…" : "Готово"}
                  </button>
                ) : (
                  <span className={`shrink-0 text-white/45 ${lg ? "text-sm" : "text-[11px]"}`}>готовится</span>
                )
              ) : null}
              {onCancelLine && !cancelled && !line.parentItemId ? (
                <button
                  type="button"
                  aria-label={`Отменить ${line.name}`}
                  onClick={() => onCancelLine(line)}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-white/10 bg-white/5 text-sm text-white/60 active:bg-white/15"
                >
                  ✕
                </button>
              ) : null}
            </div>
            {/* The sushi picked for a set: made and carried out with it. */}
            {picksOf.get(line.id)?.map((pick) => (
              <div
                key={pick.id}
                className={[
                  "pl-4 font-semibold text-emerald-200",
                  lg ? "text-base" : "text-[13px]",
                  cancelled ? "line-through" : "",
                  byReadiness && line.readyAt && !readyOnly ? "opacity-55" : "",
                ].join(" ")}
              >
                + <span className="tabular-nums">{pick.qty} ×</span> {dish(pick)}
                {pick.portion ? <span className="text-emerald-200/60"> · {pick.portion}</span> : null}
                {pick.comment ? (
                  <div className={`pl-4 font-medium text-amber-200 ${lg ? "text-base" : "text-xs"}`}>{pick.comment}</div>
                ) : null}
              </div>
            ))}
          </div>
        ))}

        {(readyOnly ? [] : ticket.cancellations).map((line) => (
          <div key={line.id} className="text-red-200/80">
            <span className="line-through">
              {line.qty} × {dish(line)}
              {line.portion ? ` · ${line.portion}` : ""}
            </span>
            <span className={`${lg ? "text-sm" : "text-[11px]"} font-semibold`}>
              {" "}
              — отменено{line.reason ? `: ${line.reason}` : ""}
            </span>
          </div>
        ))}
      </div>

      {action || canSetEta ? (
        // Pinned to the bottom so buttons line up across a grid of cards.
        <div className="mt-auto flex gap-2 pt-3">
          {canSetEta ? (
            <button
              type="button"
              onClick={onEta}
              aria-label="Время выдачи"
              className={[
                "shrink-0 rounded-xl border border-white/15 bg-white/5 px-3 font-semibold text-white/85 transition active:scale-[0.99]",
                lg ? "h-14 text-base" : "h-11 text-sm",
              ].join(" ")}
            >
              ⏱ Время
            </button>
          ) : null}
          {action ? (
            <button
              type="button"
              disabled={action.busy}
              onClick={action.onClick}
              className={[
                "min-w-0 flex-1 rounded-xl font-semibold text-black transition active:scale-[0.99] disabled:opacity-50",
                lg ? "h-14 text-lg" : "h-11 text-sm",
                action.tone === "accent" ? "bg-emerald-400" : "bg-white",
              ].join(" ")}
            >
              {action.busy ? "…" : action.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
