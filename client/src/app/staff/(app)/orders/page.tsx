"use client";

import { useCallback, useEffect, useState } from "react";
import {
  connectOrderRequest,
  dismissOrderRequest,
  isNoAnswer,
  isNoShift,
  listOrderRequests,
  listTickets,
  markTicketItemReady,
  moveTicket,
  type StaffOrderRequest,
  type StationTicket,
  type TicketAction,
} from "@/lib/staffApi";
import type { StaffRole } from "@/providers/staffSession";
import { useStaffSession } from "@/providers/staffSession";
import { usePolling } from "@/lib/usePolling";
import { useLatestLoad } from "@/lib/useLatestLoad";
import { useToast } from "@/providers/toast";
import { useScreenRefresh } from "@/lib/staffScreenRefresh";
import { emitStaffLiveSync } from "@/lib/staffLiveSync";
import { WaitBadge, TONE_BORDER, waitInfo } from "@/lib/staffQueue";
import { canCancelItems, canPrepare, canTakeOrderRequests, isBeingMade, waitsForAccept } from "@/lib/staffRoles";
import { OrderComposer } from "@/components/staff/OrderComposer";
import { TicketCard } from "@/components/staff/TicketCard";
import { CancelItemSheet, type CancelTarget } from "@/components/staff/CancelItemSheet";
import { EtaSheet, type EtaTarget } from "@/components/staff/EtaSheet";
import { TicketHistorySheet } from "@/components/staff/TicketHistorySheet";

/**
 * Everything about orders on one screen, most urgent first, one button per card:
 *
 *   Официант    Готово · несите → Заявки гостей → Готовится (только статус)
 *   Кальянщик   Готовится («Готово» сразу, без «Принять») → Отменены; «История смены»
 *   Менеджер    Заявки → Не приняты (кухня) → Готовится → Готово; ✕ = отмена
 *
 * Only the kitchen has «Принять» (see needsAccept): a new bar or hookah
 * ticket is already being made and shows «Готово».
 *
 * «Готово» at the station means made and on its way: the waiter gets a push
 * and sees it under «Готово · несите» for a few minutes — nothing to press.
 * «По готовности» (kitchen): the dishes ready so far show there on their own
 * card, the rest stays under «Готовится».
 */

const ACTION_LABEL: Record<TicketAction, string> = {
  accept: "Принять",
  ready: "Готово",
};

function nextAction(role: StaffRole | undefined, ticket: StationTicket, block: string): TicketAction | null {
  if (block === "ready" || !canPrepare(role, ticket.station)) return null;
  if (waitsForAccept(ticket)) return "accept";
  if (isBeingMade(ticket)) return "ready";
  return null;
}

const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);

/** When it was ready (a «по готовности» ticket: its latest dish). */
function readyTime(ticket: StationTicket) {
  const latest = ticket.items.reduce((max, item) => Math.max(max, time(item.readyAt)), 0);
  return latest || time(ticket.readyAt);
}

const byCreated = (a: StationTicket, b: StationTicket) => time(a.createdAt) - time(b.createdAt);
const byReady = (a: StationTicket, b: StationTicket) => readyTime(a) - readyTime(b);

type Block = { kind: "tickets"; key: string; title: string; tickets: StationTicket[] } | { kind: "requests" };

/** `readySince`: what was ready after it is still on its way to the table. */
function layoutFor(role: StaffRole | undefined, tickets: StationTicket[], readySince: string | null): Block[] {
  const of = (status: StationTicket["status"]) => tickets.filter((ticket) => ticket.status === status);
  const fresh = tickets.filter(waitsForAccept).sort(byCreated);
  const cooking = tickets.filter(isBeingMade).sort(byCreated);
  const since = time(readySince);
  // The server lists only what was ready since then: done tickets, and the
  // ready dishes of a «по готовности» one that is still cooking.
  const ready = tickets
    .filter(
      (ticket) =>
        ticket.status === "SERVED" ||
        (!!ticket.byReadiness &&
          ticket.status === "ACCEPTED" &&
          !!readySince &&
          ticket.items.some((item) => item.readyAt && time(item.readyAt) >= since))
    )
    .sort(byReady);

  if (role === "WAITER") {
    return [
      { kind: "tickets", key: "ready", title: "Готово · несите", tickets: ready },
      { kind: "requests" },
      { kind: "tickets", key: "cooking", title: "Готовится", tickets: [...fresh, ...cooking].sort(byCreated) },
    ];
  }

  if (role === "HOOKAH") {
    return [
      { kind: "tickets", key: "cooking", title: "Готовится", tickets: cooking },
      { kind: "tickets", key: "cancelled", title: "Отменены", tickets: of("CANCELLED") },
    ];
  }

  return [
    { kind: "requests" },
    { kind: "tickets", key: "new", title: "Не приняты", tickets: fresh },
    { kind: "tickets", key: "cooking", title: "Готовится", tickets: cooking },
    { kind: "tickets", key: "ready", title: "Готово", tickets: ready },
  ];
}

type ComposerTarget = {
  tableId: number;
  tableCode: string;
  sessionId: string;
};

const sectionTitle = "px-1 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/45";

export default function StaffOrdersPage() {
  const { push } = useToast();
  const { staff } = useStaffSession();
  const role = staff?.role;
  const takesRequests = canTakeOrderRequests(role);
  const isManager = canCancelItems(role);

  const [requests, setRequests] = useState<StaffOrderRequest[]>([]);
  const [tickets, setTickets] = useState<StationTicket[]>([]);
  const [readySince, setReadySince] = useState<string | null>(null);
  // The hookah master's «История смены» (the floor has its own «История» tab).
  const [historyOpen, setHistoryOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [cancelTarget, setCancelTarget] = useState<CancelTarget | null>(null);
  const [etaTarget, setEtaTarget] = useState<EtaTarget | null>(null);
  const [itemBusyId, setItemBusyId] = useState<string | null>(null);

  // Live clock so the waiting times tick between polls.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);

  const latest = useLatestLoad();

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const seq = latest.begin();
    const fetchOpts = opts?.fresh ? { fresh: true } : undefined;
    const [requestsResult, ticketsResult] = await Promise.all([
      takesRequests ? listOrderRequests(fetchOpts) : Promise.resolve(null),
      listTickets("active", fetchOpts),
    ]);
    if (!latest.accept(seq)) return ticketsResult;

    setLoaded(true);

    if (!ticketsResult.ok) {
      const noShift = isNoShift(ticketsResult);
      setErr(noShift ? null : ticketsResult.error);
      if (noShift) {
        setTickets([]);
        setRequests([]);
      }
      return ticketsResult;
    }

    setErr(null);
    setTickets(ticketsResult.data.tickets);
    setReadySince(ticketsResult.data.readySince);
    if (requestsResult?.ok) setRequests(requestsResult.data.requests);
    return ticketsResult;
  }, [takesRequests, latest]);

  usePolling(
    async () => {
      const result = await load();
      // No answer: the poll backs off until the server is back.
      if (!result.ok && isNoAnswer(result)) throw new Error(result.error);
    },
    { activeMs: 8000, idleMs: 20000, maxBackoffMs: 15_000, enabled: !!staff }
  );

  // Alerts: the shell refreshes this screen with fresh data, then sounds.
  useScreenRefresh(() => load({ fresh: true }), !!staff);

  const run = async (ticket: StationTicket, action: TicketAction) => {
    setBusyId(ticket.id);
    const result = await moveTicket(ticket.id, action);
    setBusyId(null);

    if (!result.ok) {
      push({ kind: "error", title: "Ошибка", message: result.error });
    } else {
      emitStaffLiveSync(`ticket-${action}`);
    }
    await load({ fresh: true });
  };

  // Manager, «по готовности»: one dish is ready.
  const readyItem = async (ticket: StationTicket, itemId: string) => {
    setItemBusyId(itemId);
    const result = await markTicketItemReady(ticket.id, itemId);
    setItemBusyId(null);
    if (!result.ok) push({ kind: "error", title: "Ошибка", message: result.error });
    else emitStaffLiveSync("ticket-item-ready");
    await load({ fresh: true });
  };

  const accept = async (request: StaffOrderRequest) => {
    setBusyId(request.id);
    const result = await connectOrderRequest(request.id);
    setBusyId(null);

    if (!result.ok) {
      push({ kind: "error", title: "Ошибка", message: result.error });
      return;
    }

    // The guest instantly sees "waiter is on the way"; the card stays and now
    // offers the next step.
    emitStaffLiveSync("order-request-accepted");
    await load({ fresh: true });
  };

  const dismiss = async (request: StaffOrderRequest) => {
    setBusyId(request.id);
    const result = await dismissOrderRequest(request.id);
    setBusyId(null);

    if (!result.ok) {
      push({ kind: "error", title: "Ошибка", message: result.error });
      return;
    }

    emitStaffLiveSync("order-request-dismissed");
    await load({ fresh: true });
  };

  const sortedRequests = [...requests].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );

  const ticketCard = (ticket: StationTicket, block = "") => {
    const action = nextAction(role, ticket, block);
    const readyBlock = block === "ready";
    return (
      <TicketCard
        key={`${block}:${ticket.id}`}
        ticket={ticket}
        now={now}
        showStation={role !== "HOOKAH"}
        // Under «Готово» the heading says it all.
        showStatus={!action && !readyBlock}
        readySince={readyBlock ? readySince : null}
        onItemReady={
          ticket.byReadiness && !readyBlock && canPrepare(role, ticket.station)
            ? (line) => void readyItem(ticket, line.id)
            : undefined
        }
        itemBusyId={itemBusyId}
        action={
          action
            ? {
                label: action === "ready" && ticket.byReadiness ? "Всё готово" : ACTION_LABEL[action],
                tone: action === "accept" ? "primary" : "accent",
                busy: busyId === ticket.id,
                onClick: () => void run(ticket, action),
              }
            : null
        }
        onCancelLine={
          isManager
            ? (line) =>
                setCancelTarget({
                  orderId: line.orderId,
                  itemId: line.id,
                  name: line.name,
                  qty: line.qty,
                  tableCode: ticket.table.code,
                })
            : undefined
        }
        // Whoever prepares it (manager, hookah master for hookahs) may set the
        // ready time; the waiter only sees it.
        onEta={
          // Not on a «Готово» card: that part is already done.
          !readyBlock && canPrepare(role, ticket.station)
            ? () =>
                setEtaTarget({ ticketId: ticket.id, tableCode: ticket.table.code, current: ticket.etaMinutes ?? null })
            : undefined
        }
      />
    );
  };

  const blocks = layoutFor(role, tickets, readySince);
  const nothing = loaded && !err && tickets.length === 0 && (!takesRequests || requests.length === 0);

  return (
    <div className="space-y-4">
      {err ? (
        <div className="rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">{err}</div>
      ) : null}

      {!loaded ? <div className="text-sm text-white/60">Загрузка…</div> : null}

      {nothing ? (
        <div className="rounded-3xl border border-white/10 bg-white/[0.05] p-3.5 text-sm text-white/60">
          Сейчас заказов нет.
        </div>
      ) : null}

      {blocks.map((block) => {
        if (block.kind === "requests") {
          if (!takesRequests || sortedRequests.length === 0) return null;
          return (
            <section key="requests" className="space-y-2">
              <div className={sectionTitle}>Заявки гостей · {sortedRequests.length}</div>
              {sortedRequests.map((request) => {
                const taken = request.status === "ACKED";
                const busy = busyId === request.id;
                return (
                  <div
                    key={request.id}
                    className={`rounded-3xl border bg-white/[0.05] p-3.5 ${TONE_BORDER[waitInfo(request.createdAt, now).tone]}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-lg font-bold text-white">Стол {request.table.code}</span>
                        <WaitBadge createdAt={request.createdAt} now={now} />
                      </div>
                      {taken ? (
                        <span className="shrink-0 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-200">
                          Вы идёте
                        </span>
                      ) : null}
                    </div>

                    {taken ? (
                      <>
                        <button
                          className="mt-3 h-11 w-full rounded-xl bg-emerald-400 text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-50"
                          disabled={busy}
                          onClick={() =>
                            setComposer({
                              tableId: request.table.id,
                              tableCode: request.table.code,
                              sessionId: request.session.id,
                            })
                          }
                        >
                          Пробить заказ
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void dismiss(request)}
                          className="mt-2 w-full text-xs text-white/40 underline underline-offset-4 disabled:opacity-50"
                        >
                          {busy ? "…" : "Закрыть без заказа"}
                        </button>
                      </>
                    ) : (
                      <button
                        className="mt-3 h-11 w-full rounded-xl bg-white text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-50"
                        disabled={busy}
                        onClick={() => void accept(request)}
                      >
                        {busy ? "…" : "Иду к столу"}
                      </button>
                    )}
                  </div>
                );
              })}
            </section>
          );
        }

        if (block.tickets.length === 0) return null;
        return (
          <section key={block.key} className="space-y-2">
            <div className={sectionTitle}>
              {block.title} · {block.tickets.length}
            </div>
            {block.tickets.map((ticket) => ticketCard(ticket, block.key))}
          </section>
        );
      })}

      {role === "HOOKAH" && loaded && !err ? (
        <button
          type="button"
          onClick={() => setHistoryOpen(true)}
          className="h-11 w-full rounded-xl border border-white/10 text-sm font-semibold text-white/70"
        >
          История смены
        </button>
      ) : null}

      {historyOpen ? <TicketHistorySheet onClose={() => setHistoryOpen(false)} /> : null}

      {composer ? (
        <OrderComposer
          open
          tableId={composer.tableId}
          tableCode={composer.tableCode}
          sessionId={composer.sessionId}
          onClose={() => setComposer(null)}
          onSaved={async () => {
            setComposer(null);
            emitStaffLiveSync("order-created");
            await load({ fresh: true });
          }}
        />
      ) : null}

      <EtaSheet
        target={etaTarget}
        onClose={() => setEtaTarget(null)}
        onDone={async () => {
          setEtaTarget(null);
          await load({ fresh: true });
        }}
      />

      <CancelItemSheet
        target={cancelTarget}
        onClose={() => setCancelTarget(null)}
        onDone={async () => {
          setCancelTarget(null);
          emitStaffLiveSync("order-item-cancelled");
          await load({ fresh: true });
        }}
      />
    </div>
  );
}
