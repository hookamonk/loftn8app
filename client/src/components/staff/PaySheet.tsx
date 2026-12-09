"use client";

import { useState } from "react";
import { isNoAnswer, settleTable, type PaymentMethod, type StaffActiveTableDetails, type TablePerson } from "@/lib/staffApi";
import { useToast } from "@/providers/toast";
import { StaffSheet } from "@/components/staff/StaffSheet";
import { cashbackFor } from "@/lib/cashback";
import { PickBox, QtyStepper, useLinePicks } from "@/components/staff/LinePicks";

/**
 * «Рассчитать»: who pays (their account gets 10% cashback), what they pay —
 * the whole bill or only their lines — and how. «Картой / Наличными · сумма»
 * means the money is in: the bill is confirmed at once and, once nothing is
 * left to pay, the table closes. A table of several people is settled one
 * after another: each bill takes only what it covers, the rest stays on the
 * table for the next one. A payer with cashback has «Списать»: ticked, the
 * sum and both buttons already have it taken off; left alone, it stays on
 * their account. The sheet keeps the bill as it was when «Рассчитать» was
 * tapped: a line added meanwhile is never charged unseen — the server refuses
 * (BILL_CHANGED) and the table is read again.
 */

const NONE = "none";

/** The table's bill when «Рассчитать» was tapped. */
export type PaySheetTarget = {
  tableId: number;
  tableCode: string;
  people: TablePerson[];
  items: StaffActiveTableDetails["payableItems"];
};

type SheetProps = {
  onClose: () => void;
  /** Paid; `tableClosed`: nothing is left to pay, the table is free again. */
  onPaid: (tableClosed: boolean) => void;
  /** Refused (the bill changed, the guest is paying from their phone): read the table again. */
  onStale: () => void;
};

export function PaySheet({ target, ...props }: SheetProps & { target: PaySheetTarget | null }) {
  if (!target) return null;
  return <Sheet key={target.tableId} target={target} {...props} />;
}

function Sheet({ target, onClose, onPaid, onStale }: SheetProps & { target: PaySheetTarget }) {
  const { push } = useToast();
  // The guest signed in at the table pays by default; one tap changes it.
  const [payer, setPayer] = useState<string>(target.people[0]?.sessionId ?? NONE);
  const [useCashback, setUseCashback] = useState(false);
  const [part, setPart] = useState(false);
  const { picked, toggle, setQty } = useLinePicks();
  const [busy, setBusy] = useState(false);

  const whole = target.items.reduce((sum, item) => sum + item.totalCzk, 0);
  const chosen = target.items
    .filter((item) => picked[item.orderItemId])
    .map((item) => ({ item, qty: picked[item.orderItemId] }));
  const partTotal = chosen.reduce((sum, line) => sum + line.qty * line.item.unitPriceCzk, 0);
  const total = part ? partTotal : whole;
  const person = target.people.find((p) => p.sessionId === payer) ?? null;
  const balance = person?.cashbackCzk ?? 0;
  // What comes off; the server takes exactly this at confirmation.
  const applied = person && useCashback ? Math.min(balance, total) : 0;
  const due = total - applied;

  const choosePayer = (sessionId: string) => {
    setPayer(sessionId);
    // Someone else's cashback is never taken by accident.
    setUseCashback(false);
  };

  const pay = async (method: PaymentMethod) => {
    if (busy || total <= 0) return;
    setBusy(true);
    const r = await settleTable(target.tableId, method, {
      payerSessionId: payer,
      useCashback: applied > 0,
      items: part ? chosen.map((line) => ({ orderItemId: line.item.orderItemId, qty: line.qty })) : undefined,
      expectedTotalCzk: total,
      expectedDueCzk: due,
    });
    setBusy(false);
    if (!r.ok) {
      push(
        isNoAnswer(r)
          ? { kind: "error", title: "Нет ответа от сервера", message: "Оплата могла пройти — посмотрите стол, прежде чем брать деньги ещё раз" }
          : { kind: "error", title: "Не оплачено", message: r.error }
      );
      onStale();
      return;
    }
    push({
      kind: "success",
      title: r.data.tableClosed ? `Стол ${target.tableCode} оплачен и закрыт` : `Оплачено ${due} Kč`,
      message: [
        `${due} Kč ${method === "CARD" ? "картой" : "наличными"}`,
        r.data.loyaltyAppliedCzk > 0 ? `списано ${r.data.loyaltyAppliedCzk} Kč кэшбэка` : null,
        person && due > 0 ? `начислится ${person.name}: ${cashbackFor(due)} Kč` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
    onPaid(r.data.tableClosed);
  };

  const option = (active: boolean) =>
    [
      "flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-sm transition",
      active ? "border-white/60 bg-white/15 text-white" : "border-white/10 bg-white/[0.04] text-white/80",
    ].join(" ");
  const dot = (active: boolean) => (
    <span
      aria-hidden
      className={[
        "grid h-4 w-4 shrink-0 place-items-center rounded-full border",
        active ? "border-white" : "border-white/35",
      ].join(" ")}
    >
      {active ? <span className="h-2 w-2 rounded-full bg-white" /> : null}
    </span>
  );

  return (
    <StaffSheet tableCode={target.tableCode} onClose={onClose} panelClassName="max-h-[88dvh] overflow-y-auto">
      <div className="mt-1 text-lg font-semibold text-white">Рассчитать</div>

      {target.people.length ? (
        <>
          <div className="mt-3 text-xs font-semibold text-white/55">Кто платит · кэшбэк уйдёт ему</div>
          <div className="mt-1.5 space-y-1.5">
            {target.people.map((p) => (
              <button key={p.sessionId} type="button" onClick={() => choosePayer(p.sessionId)} className={option(payer === p.sessionId)}>
                {dot(payer === p.sessionId)}
                <span className="min-w-0 truncate font-semibold">{p.name}</span>
                {p.card ? <span className="ml-auto shrink-0 text-[11px] text-white/45">карта …{p.card}</span> : null}
              </button>
            ))}
            <button type="button" onClick={() => choosePayer(NONE)} className={option(payer === NONE)}>
              {dot(payer === NONE)}
              <span>Без аккаунта · без кэшбэка</span>
            </button>
          </div>

          {/* The chosen guest has cashback: one tap takes it off this bill. */}
          {person && balance > 0 ? (
            <button
              type="button"
              onClick={() => setUseCashback((value) => !value)}
              className={[
                "mt-2 flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left text-sm transition",
                useCashback ? "border-emerald-400/60 bg-emerald-500/15" : "border-emerald-400/25 bg-emerald-500/[0.06]",
              ].join(" ")}
            >
              <span className="text-emerald-100">
                На счету <span className="font-semibold">{balance} Kč</span> кэшбэка
              </span>
              <span className="flex shrink-0 items-center gap-2 font-semibold text-white">
                <span
                  aria-hidden
                  className={[
                    "grid h-5 w-5 place-items-center rounded-md border text-[12px] font-bold",
                    useCashback ? "border-emerald-300 bg-emerald-300 text-black" : "border-white/40",
                  ].join(" ")}
                >
                  {useCashback ? "✓" : ""}
                </span>
                Списать
              </span>
            </button>
          ) : null}
        </>
      ) : null}

      <div className="mt-3 text-xs font-semibold text-white/55">Что оплачивает</div>
      <div className="mt-1.5 grid grid-cols-2 gap-2">
        <button type="button" onClick={() => setPart(false)} className={option(!part)}>
          {dot(!part)}
          <span>Весь счёт</span>
        </button>
        <button type="button" onClick={() => setPart(true)} className={option(part)}>
          {dot(part)}
          <span>Часть позиций</span>
        </button>
      </div>

      {part ? (
        <div className="mt-2 space-y-1.5">
          {target.items.map((item) => {
            const qty = picked[item.orderItemId];
            return (
              <div
                key={item.orderItemId}
                onClick={() => toggle(item.orderItemId, item.qty)}
                className={[
                  "flex cursor-pointer items-start justify-between gap-3 rounded-xl px-3 py-2 text-sm text-white/85",
                  qty ? "bg-white/15 ring-1 ring-white/40" : "bg-black/25",
                ].join(" ")}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <PickBox on={!!qty} />
                  <div className="min-w-0">
                    <div className="truncate">
                      {item.name} × {item.qty}
                    </div>
                    {qty && item.qty > 1 ? (
                      <QtyStepper value={qty} max={item.qty} onChange={(value) => setQty(item.orderItemId, value)} />
                    ) : null}
                  </div>
                </div>
                <span className="shrink-0 text-white/70">{(qty || item.qty) * item.unitPriceCzk} Kč</span>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mt-3 flex items-end justify-between border-t border-white/10 pt-3">
        <span className="text-[11px] uppercase tracking-[0.14em] text-white/50">К оплате</span>
        <span className="text-2xl font-bold tabular-nums text-white">{due} Kč</span>
      </div>
      {person && applied > 0 ? (
        <div className="mt-1 text-right text-xs text-white/55">
          {person.name} · с учётом кэшбэка {applied} Kč
        </div>
      ) : null}
      {person && due > 0 ? (
        <div className="mt-1 text-right text-xs text-emerald-200/80">
          начислится {person.name}: {cashbackFor(due)} Kč
        </div>
      ) : null}

      <div className="mt-3 grid grid-cols-2 gap-2">
        {(["CARD", "CASH"] as const).map((method) => {
          const label = method === "CARD" ? "Картой" : "Наличными";
          return (
            <button
              key={method}
              type="button"
              aria-label={`${label} · ${due} Kč`}
              disabled={busy || total <= 0}
              onClick={() => void pay(method)}
              className="flex h-12 flex-col items-center justify-center rounded-xl bg-white text-black transition active:scale-[0.99] disabled:opacity-40"
            >
              <span className="text-sm font-semibold leading-4">{label}</span>
              <span className="text-[12px] font-medium leading-4 tabular-nums text-black/60">{due} Kč</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="mt-2 h-11 w-full rounded-xl border border-white/10 text-sm font-semibold text-white/75"
      >
        Отмена
      </button>
    </StaffSheet>
  );
}
