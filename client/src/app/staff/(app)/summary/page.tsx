"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  getCurrentShift,
  getShiftReport,
  isNoAnswer,
  listShiftReports,
  openShift,
  closeShift,
  type ActiveShift,
  type ShiftSummaryRow,
} from "@/lib/staffApi";
import { usePolling } from "@/lib/usePolling";
import { subscribeStaffLiveSync } from "@/lib/staffLiveSync";
import { useStaffSession } from "@/providers/staffSession";
import { useToast } from "@/providers/toast";
import { NotificationSetup } from "@/components/staff/NotificationSetup";
import { roleLabel } from "@/lib/staffRoles";
import { floorHome } from "@/lib/staffStart";
import { clock, money } from "@/lib/shiftReportFormat";
import { ShiftReportList } from "@/components/staff/ShiftReportList";

// The manager's list shows the newest shifts only.
const SHIFT_LIST_LIMIT = 10;

const card =
  "rounded-3xl border border-white/10 bg-white/[0.05] p-3.5";
const btnPrimary =
  "h-11 w-full rounded-xl bg-white text-sm font-semibold text-black transition hover:bg-white/90 active:scale-[0.99] disabled:opacity-50";
const btnGhost =
  "h-11 w-full rounded-xl border border-white/10 bg-transparent text-sm font-semibold text-white/75 transition hover:bg-white/10 hover:text-white disabled:opacity-50";

export default function StaffShiftPage() {
  const router = useRouter();
  const { staff } = useStaffSession();
  const { push } = useToast();
  const [reports, setReports] = useState<ShiftSummaryRow[] | null>(null);
  const [reportsFailed, setReportsFailed] = useState(false);

  // undefined: not known yet (loading, or no answer) — never shown as «Не открыта».
  const [shift, setShift] = useState<ActiveShift | null | undefined>(undefined);
  const [shiftFailed, setShiftFailed] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isAdmin = staff?.role === "ADMIN";
  const isManager = staff?.role === "MANAGER";

  const load = useCallback(async () => {
    const r = await getCurrentShift();
    if (!r.ok) {
      setShiftFailed(true);
      // No answer: the poll backs off until the server is back.
      if (isNoAnswer(r)) throw new Error(r.error);
      return;
    }
    setShiftFailed(false);
    setShift(r.data.shift);
  }, []);

  const { tick } = usePolling(load, { activeMs: 15000, idleMs: 45000, enabled: !isAdmin });

  // The shell joins the open shift by itself (StaffShell): «В смене» shows it
  // right away instead of at the next poll.
  useEffect(() => subscribeStaffLiveSync(() => void tick()), [tick]);

  // The floor waits here while no shift is open (the app opens here then).
  // Once it opens — this manager's «Открыть смену», or from another phone —
  // on to «Столы». Someone who comes here during an open shift stays.
  const home = floorHome(staff?.role);
  const sawNoShift = useRef(false);
  useEffect(() => {
    if (shift === null) sawNoShift.current = true;
    else if (shift && sawNoShift.current && home) {
      sawNoShift.current = false;
      router.replace(home);
    }
  }, [shift, home, router]);

  // The manager's shift reports (the open shift on top, live).
  const loadReports = useCallback(async () => {
    const r = await listShiftReports(undefined, SHIFT_LIST_LIMIT);
    if (r.ok) {
      setReports(r.data.shifts);
      setReportsFailed(false);
    } else {
      setReportsFailed(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the list (async), again when a shift opens or closes
    if (isManager) void loadReports();
  }, [isManager, loadReports, shift?.id]);

  // Closing: show what the app collected and what is still unpaid in it, then
  // close and go straight to the report for the Septim reconciliation.
  const closeWithReport = async () => {
    if (!shift) return;
    setBusy(true);
    setErr(null);
    const preview = await getShiftReport(shift.id);
    setBusy(false);

    const lines = ["Закрыть смену? Все столы будут отключены."];
    if (preview.ok) {
      const { money: m, orders } = preview.data.report;
      lines.push(
        "",
        `Карта: ${money(m.card.totalCzk)}`,
        `Наличные: ${money(m.cash.totalCzk)}`,
        `Не оплачено в приложении: ${money(orders.unpaidCzk)}${orders.unpaidTables.length ? ` (столов: ${orders.unpaidTables.length})` : ""}`
      );
    }
    if (!window.confirm(lines.join("\n"))) return;

    setBusy(true);
    const r = await closeShift();
    setBusy(false);
    if (!r.ok) {
      // The server's own text, as is: e.g. PENDING_PAYMENTS lists the tables
      // with bills still waiting («Есть неподтверждённые счета: стол 3, 6…»).
      setErr(r.error || "Не удалось закрыть смену");
      return;
    }
    push({ kind: "success", title: "Смена закрыта" });
    router.push(`/staff/reports/${r.data.shiftId}`);
  };

  type ShiftAction = () => Promise<{ ok: true } | { ok: false; error: string }>;

  const run = async (action: ShiftAction, okTitle: string) => {
    setBusy(true);
    setErr(null);
    const r = await action();
    setBusy(false);

    if (r.ok) push({ kind: "success", title: okTitle });
    else setErr(r.error);
    // Either way the screen shows the shift as it is now (opened from another phone…).
    await load().catch(() => {});
  };

  const participants = shift?.participants ?? [];

  if (isAdmin) {
    return (
      <div className={card}>
        <div className="text-lg font-semibold text-white">Режим администратора</div>
        <div className="mt-2 text-sm text-white/60">
          Ваш раздел — консоль: статистика по точкам, редактор меню и список гостей с бонусами.
        </div>
        <Link
          href="/staff/admin"
          className="mt-4 inline-flex rounded-2xl bg-white px-4 py-3 text-sm font-semibold text-black"
        >
          Открыть
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xl font-semibold text-white">Смена</div>
            <div className="mt-1 text-xs text-white/50">{roleLabel(staff?.role)}</div>
          </div>

          {shift ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/12 px-3 py-1 text-xs font-semibold text-emerald-200">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              Открыта с {clock(shift.openedAt)}
            </span>
          ) : shift === null ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-400/10 px-3 py-1 text-xs font-semibold text-amber-200">
              <span className="h-2 w-2 rounded-full bg-amber-400" />
              Не открыта
            </span>
          ) : null}
        </div>

        <div className="mt-4 grid gap-2">
          {shift === undefined ? (
            shiftFailed ? (
              <button
                type="button"
                onClick={() => void tick()}
                className="text-left text-sm text-red-200/80"
              >
                Не удалось загрузить смену. Повторить
              </button>
            ) : (
              <div className="text-sm text-white/50">Загрузка…</div>
            )
          ) : null}

          {/* No shift: a manager opens it; everyone else waits (the shell's banner says so). */}
          {shift === null && isManager ? (
            <button className={btnPrimary} disabled={busy} onClick={() => void run(openShift, "Смена открыта")}>
              Открыть смену
            </button>
          ) : null}

          {shift && isManager ? (
            <button className={btnGhost} disabled={busy} onClick={() => void closeWithReport()}>
              Закрыть смену
            </button>
          ) : null}
        </div>

        {participants.length ? (
          <div className="mt-4 border-t border-white/8 pt-3">
            <div className="text-[11px] uppercase tracking-[0.16em] text-white/40">В смене</div>
            <div className="mt-2 flex flex-wrap gap-2">
              {participants.map((p) => (
                <span
                  key={p.id}
                  className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-white/80"
                >
                  {p.staff?.username ?? p.staffId} · {roleLabel(p.role)}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {err ? (
          <div className="mt-3 rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">
            {err}
          </div>
        ) : null}
      </div>

      {isManager ? (
        <div className={card}>
          <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-white/45">Статистика смен</div>
          <div className="mt-1">
            {reports ? (
              <ShiftReportList shifts={reports} />
            ) : reportsFailed ? (
              <button
                type="button"
                onClick={() => {
                  setReportsFailed(false);
                  void loadReports();
                }}
                className="text-left text-sm text-red-200/80"
              >
                Не удалось загрузить. Повторить
              </button>
            ) : (
              <div className="text-sm text-white/50">Загрузка…</div>
            )}
          </div>
        </div>
      ) : null}

      <NotificationSetup />
    </div>
  );
}
