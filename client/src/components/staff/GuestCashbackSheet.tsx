"use client";

import { useEffect, useRef, useState } from "react";
import {
  ADMIN_VENUES,
  adjustAdminGuestCashback,
  getAdminGuestCashback,
  isNoAnswer,
  newDraftId,
  type AdminCashbackVenue,
  type AdminGuestCashback,
} from "@/lib/staffApi";
import { useEscapeToClose } from "@/lib/useModalA11y";
import { useToast } from "@/providers/toast";
import { MAIN_ADMIN_VENUE } from "@/app/staff/(app)/admin/adminUi";

/**
 * Admin: one guest's cashback at one venue — the balance, «Начислить» (usable
 * from the next day) and «Списать» (at once, never more than they have), and
 * every hand-made operation with who did it and why.
 */

// The venue that uses the app first.
const VENUES = [...ADMIN_VENUES].sort(
  (a, b) => Number(b.key === MAIN_ADMIN_VENUE) - Number(a.key === MAIN_ADMIN_VENUE)
);

// The server's CASHBACK_ADJUST_MAX_CZK.
const MAX_CZK = 100_000;

// In the venue's time, whatever zone the device is set to.
function when(value: string) {
  return new Date(value).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Prague",
  });
}

export function GuestCashbackSheet({
  guest,
  initialVenue,
  onClose,
  onChanged,
}: {
  guest: { id: string; name: string; email: string | null; phone: string | null };
  initialVenue: AdminCashbackVenue;
  onClose: () => void;
  /** After an operation: the guests list refreshes its bonus column. */
  onChanged: () => void;
}) {
  const { push } = useToast();
  useEscapeToClose(true, onClose);

  const [venue, setVenue] = useState<AdminCashbackVenue>(initialVenue);
  const [data, setData] = useState<AdminGuestCashback | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState<"credit" | "debit" | null>(null);
  const [busy, setBusy] = useState(false);
  // A ref, not the state: a double tap must never credit twice.
  const busyRef = useRef(false);
  // One id per operation, kept while the same one is retried: the server
  // applies it once even if an answer was lost.
  const opRef = useRef<{ key: string; id: string } | null>(null);
  // Bumped to read the balance again (an operation's answer was lost).
  const [reloads, setReloads] = useState(0);

  // The balance of the chosen venue; a late answer for a venue no longer shown is dropped.
  useEffect(() => {
    let current = true;
    void getAdminGuestCashback(guest.id, venue).then((r) => {
      if (!current) return;
      if (r.ok) {
        setData(r.data);
        setErr(null);
      } else setErr(r.error || "Не удалось загрузить кешбэк");
      setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [guest.id, venue, reloads]);

  const chooseVenue = (next: AdminCashbackVenue) => {
    if (next === venue) return;
    setVenue(next);
    setData(null);
    setErr(null);
    setConfirm(null);
    setLoading(true);
  };

  const value = Number(amount);
  const amountOk = /^\d+$/.test(amount.trim()) && value >= 1 && value <= MAX_CZK;
  const total = (data?.availableCzk ?? 0) + (data?.pendingCzk ?? 0);
  const canCredit = amountOk && !!data && !busy;
  const canDebit = amountOk && !!data && value <= total && !busy;

  const submit = async (action: "credit" | "debit") => {
    if (busyRef.current || !amountOk) return;
    busyRef.current = true;
    setBusy(true);
    const why = reason.trim();
    const key = [guest.id, venue, action, value, why].join("|");
    if (opRef.current?.key !== key) opRef.current = { key, id: newDraftId() };
    const r = await adjustAdminGuestCashback(guest.id, {
      venue,
      action,
      amountCzk: value,
      ...(why ? { reason: why } : {}),
      clientOpId: opRef.current.id,
    }).finally(() => {
      busyRef.current = false;
      setBusy(false);
    });
    setConfirm(null);
    if (!r.ok) {
      if (isNoAnswer(r)) {
        // It may have gone through: show the real balance and journal, so a
        // second tap is a conscious one (the same one again is applied once).
        setReloads((n) => n + 1);
        onChanged();
        push({ kind: "error", title: "Нет ответа от сервера", message: "Операция могла пройти — проверьте журнал" });
        return;
      }
      push({ kind: "error", title: "Не получилось", message: r.error });
      return;
    }
    opRef.current = null;
    setData(r.data);
    setAmount("");
    setReason("");
    push({
      kind: "success",
      title: action === "credit" ? `Начислено ${value} Kč` : `Списано ${value} Kč`,
      message: action === "credit" ? `${guest.name} · доступно с завтра` : `${guest.name} · уже снято с баланса`,
    });
    onChanged();
  };

  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true">
      <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-t-[24px] border border-white/10 bg-[#0c0c11] staff-sheet-bottom sm:rounded-[24px]">
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0">
            <div className="truncate text-base font-semibold text-white">{guest.name}</div>
            <div className="truncate text-xs text-white/45">{guest.email || guest.phone || "—"}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-9 shrink-0 rounded-xl border border-white/10 bg-white/5 px-3 text-xs font-semibold text-white/80"
          >
            Закрыть
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-5">
          <div className="flex gap-1 rounded-2xl border border-white/10 bg-black/30 p-1">
            {VENUES.map((v) => (
              <button
                key={v.key}
                type="button"
                onClick={() => chooseVenue(v.key)}
                className={[
                  "h-9 flex-1 rounded-xl text-xs font-semibold transition",
                  v.key === venue ? "bg-white text-black" : "text-white/65",
                ].join(" ")}
              >
                {v.label}
              </button>
            ))}
          </div>

          <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
            <div className="text-[11px] uppercase tracking-[0.14em] text-white/45">Кешбэк · доступно сейчас</div>
            <div className="mt-1 text-3xl font-bold tabular-nums text-emerald-300">
              {loading && !data ? "…" : `${data?.availableCzk ?? 0} Kč`}
            </div>
            {data && data.pendingCzk > 0 ? (
              <div className="mt-0.5 text-xs text-white/50">+{data.pendingCzk} Kč станет доступно с завтра</div>
            ) : null}
          </div>

          {err ? (
            <div className="rounded-2xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">{err}</div>
          ) : null}

          <div className="space-y-2">
            <input
              aria-label="Сумма, Kč"
              inputMode="numeric"
              placeholder="Сумма, Kč"
              value={amount}
              maxLength={6}
              onChange={(e) => {
                setAmount(e.target.value.replace(/[^\d]/g, ""));
                setConfirm(null);
              }}
              className="h-12 w-full rounded-2xl border border-white/10 bg-black/30 px-4 text-base font-semibold text-white outline-none placeholder:text-white/30 focus:border-white/25"
            />
            <input
              aria-label="Причина"
              placeholder="Причина (необязательно)"
              value={reason}
              maxLength={200}
              onChange={(e) => setReason(e.target.value)}
              className="h-11 w-full rounded-2xl border border-white/10 bg-black/30 px-4 text-sm text-white outline-none placeholder:text-white/30 focus:border-white/25"
            />

            {confirm ? (
              <div className="rounded-2xl border border-white/15 bg-white/[0.06] p-3">
                <div className="text-sm font-semibold text-white">
                  {confirm === "credit" ? `Начислить ${value} Kč?` : `Списать ${value} Kč?`}
                </div>
                <div className="mt-0.5 text-xs text-white/50">
                  {guest.name} · {data?.venue.name}
                  {confirm === "credit" ? " · доступно с завтра" : " · сразу"}
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submit(confirm)}
                    className={[
                      "h-11 rounded-xl text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-50",
                      confirm === "credit" ? "bg-emerald-400" : "bg-red-300",
                    ].join(" ")}
                  >
                    {busy ? "…" : confirm === "credit" ? "Да, начислить" : "Да, списать"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirm(null)}
                    className="h-11 rounded-xl border border-white/10 bg-white/5 text-sm font-semibold text-white/80"
                  >
                    Отмена
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!canCredit}
                  onClick={() => setConfirm("credit")}
                  className="h-12 rounded-2xl bg-emerald-400 text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-40"
                >
                  Начислить
                </button>
                <button
                  type="button"
                  disabled={!canDebit}
                  onClick={() => setConfirm("debit")}
                  className="h-12 rounded-2xl border border-red-300/40 bg-red-500/15 text-sm font-semibold text-red-100 transition active:scale-[0.99] disabled:opacity-40"
                >
                  Списать
                </button>
              </div>
            )}
            {amountOk && data && value > total && !confirm ? (
              <div className="text-xs text-red-200/80">Списать можно не больше {total} Kč — столько у гостя на балансе.</div>
            ) : (
              <div className="text-xs text-white/40">Начисленное станет доступно с завтра. Списание — сразу.</div>
            )}
          </div>

          <div>
            <div className="mb-2 text-[11px] uppercase tracking-[0.14em] text-white/45">Ручные операции</div>
            {data && data.adjustments.length > 0 ? (
              <div className="space-y-1.5">
                {data.adjustments.map((row) => (
                  <div key={row.id} className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                    <div className="flex items-center justify-between gap-3">
                      <span
                        className={[
                          "text-sm font-semibold tabular-nums",
                          row.amountCzk > 0 ? "text-emerald-300" : "text-red-200",
                        ].join(" ")}
                      >
                        {row.amountCzk > 0 ? `+${row.amountCzk}` : `−${Math.abs(row.amountCzk)}`} Kč
                      </span>
                      <span className="text-[11px] text-white/40">
                        {when(row.createdAt)} · {row.staff}
                      </span>
                    </div>
                    {row.reason ? <div className="mt-0.5 text-xs text-white/60">{row.reason}</div> : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-xs text-white/40">{loading ? "…" : "Пока не было."}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
