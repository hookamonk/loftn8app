"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import {
  isNoAnswer,
  isNoShift,
  listActiveTables,
  openTable,
  type StaffActiveTable,
  type StaffFreeTable,
} from "@/lib/staffApi";
import { usePolling } from "@/lib/usePolling";
import { useLatestLoad } from "@/lib/useLatestLoad";
import { useScreenRefresh } from "@/lib/staffScreenRefresh";
import { emitStaffLiveSync } from "@/lib/staffLiveSync";
import { clock } from "@/lib/shiftReportFormat";
import { useStaffSession } from "@/providers/staffSession";
import { useToast } from "@/providers/toast";
import { OrderComposer } from "@/components/staff/OrderComposer";

const card =
  "rounded-3xl border border-white/10 bg-white/[0.05] p-3.5";
const btnGhost =
  "rounded-2xl border border-white/10 bg-transparent px-4 py-3 text-sm font-semibold text-white/75 transition hover:bg-white/10 hover:text-white";

// Priority status of an active table, most attention-worthy first.
function tableStatus(entry: StaffActiveTable) {
  if (entry.pendingPaymentsCount > 0)
    return { key: "pay", label: "Ждёт оплату", dot: "bg-sky-400", ring: "border-sky-400/45", chip: "bg-sky-500/20 text-sky-200", rank: 0 };
  if (entry.activeCallsCount > 0)
    return { key: "call", label: "Вызов", dot: "bg-amber-400", ring: "border-amber-400/45", chip: "bg-amber-400/20 text-amber-200", rank: 1 };
  if (entry.openItemsCount > 0)
    return { key: "order", label: "Заказ", dot: "bg-emerald-400", ring: "border-emerald-400/45", chip: "bg-emerald-500/20 text-emerald-200", rank: 2 };
  // Active but nothing pending — still "alive", shown with a calm green accent.
  return { key: "idle", label: "Активен", dot: "bg-emerald-400", ring: "border-emerald-400/30", chip: "bg-emerald-500/12 text-emerald-200/90", rank: 3 };
}

export default function StaffTablesPage() {
  const { push } = useToast();
  const [tables, setTables] = useState<StaffActiveTable[]>([]);
  const [freeTables, setFreeTables] = useState<StaffFreeTable[]>([]);
  const [openingId, setOpeningId] = useState<number | null>(null);
  // A free table just opened: its order screen, right over this board.
  const [ordering, setOrdering] = useState<(StaffFreeTable & { sessionId: string }) | null>(null);
  // Some answer came (the board, or "no shift").
  const [loaded, setLoaded] = useState(false);
  const { staff } = useStaffSession();
  // Waiters and managers open a free table with one tap (guests who didn't
  // scan, pre-orders); a regular is added in the table card («+ Гость»).
  const canOpen = staff?.role === "WAITER" || staff?.role === "MANAGER" || staff?.role === "ADMIN";
  // An error stays until the next answer that worked — it never blinks.
  const [err, setErr] = useState<string | null>(null);
  // When the board was last read.
  const [last, setLast] = useState<string | null>(null);

  const latest = useLatestLoad();

  const load = useCallback(
    async (opts?: { fresh?: boolean }) => {
      const seq = latest.begin();
      const result = await listActiveTables(opts?.fresh ? { fresh: true } : undefined);
      if (!latest.accept(seq)) return result;

      // No open shift: no tables to show — empty board, no error.
      if (isNoShift(result)) {
        setLoaded(true);
        setErr(null);
        setTables([]);
        setFreeTables([]);
        return result;
      }

      if (!result.ok) {
        setErr(result.error);
        return result;
      }

      setLoaded(true);
      setErr(null);
      setTables(result.data.tables);
      setFreeTables(result.data.freeTables);
      setLast(new Date().toISOString());
      return result;
    },
    [latest]
  );

  const openFree = async (table: StaffFreeTable) => {
    if (openingId !== null) return;
    setOpeningId(table.id);
    const result = await openTable(table.id);
    setOpeningId(null);
    if (!result.ok) {
      push({ kind: "error", title: "Стол не открылся", message: result.error });
      return;
    }
    setOrdering({ ...table, sessionId: result.data.sessionId });
    void load({ fresh: true });
  };

  const { tick } = usePolling(
    async () => {
      const result = await load();
      // No answer: the poll backs off until the server is back.
      if (!result.ok && isNoAnswer(result)) throw new Error(result.error);
    },
    { activeMs: 5000, idleMs: 12000, maxBackoffMs: 15_000 }
  );

  // Alerts and every change at any table: the shell refreshes this board
  // with fresh data, then sounds.
  useScreenRefresh(() => load({ fresh: true }));

  // Surface the tables that need attention first.
  const sorted = [...tables].sort((a, b) => {
    const r = tableStatus(a).rank - tableStatus(b).rank;
    if (r !== 0) return r;
    return a.table.code.localeCompare(b.table.code, undefined, { numeric: true });
  });

  const attention = tables.filter((t) => t.pendingPaymentsCount > 0 || t.activeCallsCount > 0).length;

  return (
    <div>
      <div className={card}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xl font-semibold text-white">Столы</div>
            <div className="mt-1.5 text-xs text-white/55">
              Активных: {tables.length}
              {attention > 0 ? ` • требуют внимания: ${attention}` : ""}
              {last ? ` • ${clock(last)}` : ""}
            </div>
          </div>

          <button className={btnGhost} onClick={() => void tick()}>
            Обновить
          </button>
        </div>

        {err ? (
          <div className="mt-4 rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">
            {err}
          </div>
        ) : null}
      </div>

      {!loaded && !err ? <div className="mt-4 text-sm text-white/60">Загрузка…</div> : null}

      <div className="mt-4 grid grid-cols-2 gap-3">
        {sorted.map((entry) => {
          const s = tableStatus(entry);
          return (
            <div key={entry.session.id} className={`flex flex-col rounded-3xl border bg-white/[0.05] ${s.ring}`}>
            <Link
              href={`/staff/tables/${entry.table.id}`}
              className="rounded-3xl p-3.5 transition active:scale-[0.98] hover:bg-white/[0.04]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="truncate text-lg font-bold text-white">
                  {entry.table.code}
                </div>
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${s.dot}`} />
              </div>

              <div className={`mt-2 inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${s.chip}`}>
                {s.label}
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-white/70">
                {entry.openItemsCount > 0 ? (
                  <span className="rounded-md bg-white/8 px-1.5 py-0.5">🍽 {entry.openItemsCount}</span>
                ) : null}
                {entry.activeCallsCount > 0 ? (
                  <span className="rounded-md bg-white/8 px-1.5 py-0.5">🔔 {entry.activeCallsCount}</span>
                ) : null}
                {entry.pendingPaymentsCount > 0 ? (
                  <span className="rounded-md bg-white/8 px-1.5 py-0.5">💳 {entry.pendingPaymentsCount}</span>
                ) : null}
              </div>

              <div className="mt-2 truncate text-[11px] text-white/45">
                {entry.guests?.length
                  ? entry.guests.length > 2
                    ? `${entry.guests.slice(0, 2).join(", ")} +${entry.guests.length - 2}`
                    : entry.guests.join(", ")
                  : "Гость"}{" "}
                · {clock(entry.lastActivityAt)}
              </div>
            </Link>
            </div>
          );
        })}
      </div>

      {loaded && !err && tables.length === 0 ? (
        <div className={`${card} mt-4 text-sm text-white/60`}>Сейчас нет активных столов.</div>
      ) : null}

      {/* Every other table: one tap opens it and the order screen comes up. */}
      {canOpen && freeTables.length > 0 ? (
        <div className="mt-5">
          <div className="mb-2 px-1 text-xs font-semibold text-white/45">Свободные · {freeTables.length}</div>
          <div className="grid grid-cols-4 gap-2">
            {freeTables.map((table) => (
              <button
                key={table.id}
                type="button"
                disabled={openingId !== null}
                onClick={() => void openFree(table)}
                className="h-12 rounded-xl border border-white/12 bg-white/[0.06] text-sm font-bold text-white transition active:scale-[0.98] disabled:opacity-60"
              >
                {openingId === table.id ? "…" : table.code}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {ordering ? (
        <OrderComposer
          open
          tableId={ordering.id}
          tableCode={ordering.code}
          sessionId={ordering.sessionId}
          onClose={() => setOrdering(null)}
          onSaved={() => {
            setOrdering(null);
            emitStaffLiveSync("order-created");
            void load({ fresh: true });
          }}
        />
      ) : null}
    </div>
  );
}
