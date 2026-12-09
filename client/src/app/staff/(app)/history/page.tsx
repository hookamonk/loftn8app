"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  getBillHistory,
  getOrderHistory,
  isNoAnswer,
  isNoShift,
  type BillHistoryEntry,
  type OrderHistoryEntry,
} from "@/lib/staffApi";
import { usePolling } from "@/lib/usePolling";
import { useLatestLoad } from "@/lib/useLatestLoad";
import { STATION_LABEL, homeForRole } from "@/lib/staffRoles";
import { clock, money } from "@/lib/shiftReportFormat";
import { useStaffSession } from "@/providers/staffSession";

/**
 * «История» (waiters, manager): what happened this shift, for control.
 *   Заказы          every «Отправить заказ»: time, table, who, what, sum, status
 *   Закрытые счета  every paid bill: time, table, guest, card / cash, sum,
 *                   cashback, tip, who took it; a tap shows what was in it
 * Read-only, newest first, refreshes by itself. A bill reads as in the shift
 * report: on top what was collected (with the tip), below the bill, the
 * cashback and the tip.
 */

type Tab = "orders" | "bills";

const PART_STATUS: Record<OrderHistoryEntry["parts"][number]["status"], string> = {
  NEW: "готовится",
  ACCEPTED: "готовится",
  SERVED: "готово",
  CANCELLED: "отменён",
};

function OrderCard({ order }: { order: OrderHistoryEntry }) {
  return (
    <div data-history-order={order.id} className="rounded-2xl border border-white/10 bg-white/[0.04] px-3 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 text-sm font-semibold text-white">
          <span className="tabular-nums text-white/55">{clock(order.at)}</span> · Стол {order.table}
          {order.by ? <span className="font-normal text-white/45"> · {order.by}</span> : null}
        </div>
        <div className="shrink-0 text-sm font-semibold tabular-nums text-white">{money(order.totalCzk)}</div>
      </div>

      {order.comment ? <div className="mt-1 text-xs font-medium text-amber-200">К заказу: {order.comment}</div> : null}

      <div className="mt-1 space-y-0.5 text-[13px]">
        {order.lines.map((line) => (
          <div key={line.id}>
            <div className="text-white/85">
              <span className="font-semibold tabular-nums">{line.qty} ×</span> {line.name}
              {line.portion ? <span className="text-white/45"> · {line.portion}</span> : null}
            </div>
            {line.comment ? <div className="text-xs text-amber-200">{line.comment}</div> : null}
            {line.picks.map((pick) => (
              <div key={pick.id} className="pl-4 text-xs text-emerald-200/90">
                + {pick.qty} × {pick.name}
                {pick.comment ? <span className="text-amber-200"> · {pick.comment}</span> : null}
              </div>
            ))}
          </div>
        ))}
        {order.cancelled.map((c) => (
          <div key={c.id} className="text-xs text-red-200/85">
            <span className="line-through">
              {c.qty} × {c.name}
            </span>{" "}
            — отменено {clock(c.at)}
            {c.reason ? `: ${c.reason}` : ""} · {c.by}
          </div>
        ))}
      </div>

      <div className="mt-1.5 flex flex-wrap gap-1">
        {order.parts.map((part) => (
          <span
            key={part.station}
            className={[
              "rounded-full px-2 py-0.5 text-[11px] font-semibold",
              part.status === "SERVED"
                ? "bg-emerald-500/15 text-emerald-200"
                : part.status === "CANCELLED"
                  ? "bg-white/8 text-white/45"
                  : "bg-amber-400/15 text-amber-100",
            ].join(" ")}
          >
            {STATION_LABEL[part.station]} · {PART_STATUS[part.status]}
            {part.doneAt ? ` ${clock(part.doneAt)}` : ""}
          </span>
        ))}
      </div>
    </div>
  );
}

function BillCard({ bill }: { bill: BillHistoryEntry }) {
  const [open, setOpen] = useState(false);
  const extras = bill.cashbackCzk > 0 || bill.tipCzk > 0;
  return (
    <button
      type="button"
      data-history-bill={bill.id}
      onClick={() => setOpen((value) => !value)}
      aria-expanded={open}
      className="block w-full rounded-2xl border border-white/10 bg-white/[0.04] px-3 py-2.5 text-left"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 text-sm font-semibold text-white">
          <span className="tabular-nums text-white/55">{clock(bill.at)}</span> · Стол {bill.table}
        </div>
        <div className="shrink-0 text-right text-sm font-semibold tabular-nums text-white">
          {bill.method === "CARD" ? "Картой" : "Наличными"} {money(bill.amountCzk + bill.tipCzk)}
        </div>
      </div>
      <div className="mt-0.5 text-xs text-white/55">
        {bill.guest ?? "Без аккаунта"}
        {extras ? ` · счёт ${money(bill.billTotalCzk)}` : ""}
        {bill.cashbackCzk > 0 ? ` · кэшбэк −${money(bill.cashbackCzk)}` : ""}
        {bill.tipCzk > 0 ? ` · чаевые ${money(bill.tipCzk)}` : ""} · рассчитал {bill.by}
      </div>
      {open ? (
        <div className="mt-1.5 space-y-0.5 border-t border-white/10 pt-1.5 text-[13px]">
          {bill.lines.length ? (
            bill.lines.map((line, index) => (
              <div key={index} className="flex justify-between gap-2 text-white/85">
                <span className="min-w-0">
                  <span className="font-semibold tabular-nums">{line.qty} ×</span> {line.name}
                </span>
                <span className="shrink-0 tabular-nums text-white/60">{money(line.totalCzk)}</span>
              </div>
            ))
          ) : (
            <div className="text-white/45">Состав счёта не сохранился</div>
          )}
        </div>
      ) : null}
    </button>
  );
}

export default function StaffHistoryPage() {
  const router = useRouter();
  const { staff } = useStaffSession();
  // Only the floor has «История» (the server says the same); anyone else
  // who opens the address lands on their own screen.
  const allowed = staff?.role === "WAITER" || staff?.role === "MANAGER";
  useEffect(() => {
    if (staff && !allowed) router.replace(homeForRole(staff.role));
  }, [staff, allowed, router]);
  const [tab, setTab] = useState<Tab>("orders");
  const [orders, setOrders] = useState<OrderHistoryEntry[] | null>(null);
  const [bills, setBills] = useState<BillHistoryEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // The tab the next answer is for (read by the poller too).
  const tabRef = useRef<Tab>("orders");
  const latest = useLatestLoad();
  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const seq = latest.begin();
    const current = tabRef.current;
    const fetchOpts = opts?.fresh ? { fresh: true } : undefined;
    const r = current === "orders" ? await getOrderHistory(fetchOpts) : await getBillHistory(fetchOpts);
    if (!latest.accept(seq)) return;
    if (!r.ok) {
      // No open shift: the shell already says so.
      if (isNoShift(r)) {
        setErr(null);
        if (current === "orders") setOrders([]);
        else setBills([]);
        return;
      }
      setErr(r.error);
      if (isNoAnswer(r)) throw new Error(r.error);
      return;
    }
    setErr(null);
    if (current === "orders") setOrders(r.data as OrderHistoryEntry[]);
    else setBills(r.data as BillHistoryEntry[]);
  }, [latest]);

  // For control, not a live screen: once a minute, at each tab switch and at
  // each return to the app — the whole shift each time, so never on alerts.
  usePolling(() => load(), { activeMs: 60_000, idleMs: 120_000, immediate: true, enabled: allowed });

  const switchTab = (next: Tab) => {
    if (tabRef.current === next) return;
    tabRef.current = next;
    setTab(next);
    setErr(null);
    // An answer still on its way is for the other tab.
    latest.invalidate();
    void load({ fresh: true }).catch(() => {});
  };

  const list = tab === "orders" ? orders : bills;
  const cardTotal = (bills ?? []).filter((b) => b.method === "CARD").reduce((sum, b) => sum + b.amountCzk + b.tipCzk, 0);
  const cashTotal = (bills ?? []).filter((b) => b.method === "CASH").reduce((sum, b) => sum + b.amountCzk + b.tipCzk, 0);

  if (!allowed) return null;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-1 rounded-2xl border border-white/10 bg-white/[0.04] p-1" role="tablist">
        {(
          [
            ["orders", "Заказы"],
            ["bills", "Закрытые счета"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => switchTab(key)}
            className={`h-9 rounded-xl text-sm font-semibold transition ${
              tab === key ? "bg-white text-black" : "text-white/65 active:bg-white/10"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {err ? <div className="rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">{err}</div> : null}
      {!list && !err ? <div className="py-10 text-center text-sm text-white/45">Загрузка…</div> : null}

      {tab === "orders" && orders ? (
        <>
          {orders.length ? (
            <div className="px-1 text-xs text-white/50">
              Заказов: {orders.length} · на {money(orders.reduce((sum, o) => sum + o.totalCzk, 0))}
            </div>
          ) : (
            <div className="py-10 text-center text-sm text-white/45">За смену заказов ещё не было</div>
          )}
          <div className="space-y-2">
            {orders.map((order) => (
              <OrderCard key={order.id} order={order} />
            ))}
          </div>
        </>
      ) : null}

      {tab === "bills" && bills ? (
        <>
          {bills.length ? (
            <div className="px-1 text-xs text-white/50">
              Счетов: {bills.length} · картой {money(cardTotal)} · наличными {money(cashTotal)} (с чаевыми)
            </div>
          ) : (
            <div className="py-10 text-center text-sm text-white/45">Оплаченных счетов ещё нет</div>
          )}
          <div className="space-y-2">
            {bills.map((bill) => (
              <BillCard key={bill.id} bill={bill} />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
