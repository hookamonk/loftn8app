"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  callWaiterFromStation,
  isNoAnswer,
  isNoShift,
  joinShift,
  listCalls,
  listTickets,
  markTicketItemReady,
  moveTicket,
  notifyStaffUnauthorized,
  staffLogout,
  updateCallStatus,
  type StaffCall,
  type StationCallState,
  type StationTicket,
} from "@/lib/staffApi";
import { useStaffSession } from "@/providers/staffSession";
import { useToast } from "@/providers/toast";
import { usePolling } from "@/lib/usePolling";
import { useStaffEvents } from "@/lib/useStaffEvents";
import { useStaffPushEvents } from "@/lib/useStaffPushEvents";
import {
  fireInAppAlert,
  isAlertKind,
  isAudioArmed,
  setStationAlertProfile,
  type StaffAlertKind,
} from "@/lib/staffAlerts";
import { closeSeenTicketNotifications, unsubscribePushOnLogout } from "@/lib/staffPush";
import { HEARD_TTL_MS, REMINDER_MERGE_MS, useArmedSound, useQueuedSounds, type QueuedSound } from "@/lib/useAlertSounds";
import { shortVenueName } from "@/lib/venue";
import { isBeingMade, stationScreenTitle, stationSectionsOfRole, waitsForAccept } from "@/lib/staffRoles";
import type { MenuSection } from "@/types";
import { TicketCard } from "@/components/staff/TicketCard";
import { EtaSheet, type EtaTarget } from "@/components/staff/EtaSheet";
import { NotificationSetup } from "@/components/staff/NotificationSetup";
import { TicketHistorySheet } from "@/components/staff/TicketHistorySheet";

/**
 * Station tablet: kitchen, bar or hookah zone. Only this station's tickets,
 * oldest first, one big button each:
 *
 *   kitchen      new → «Принять» (stops the reminder chime) → «Готово»
 *   bar, hookahs new → «Готово» at once (someone always stands there)
 *
 * «Готово» alerts the waiter (a hookah is carried out by whoever made it). A
 * kitchen ticket nobody accepted re-alerts every couple of minutes until
 * someone does. The screen is kept awake and asks for one tap if sound is
 * blocked. «История» next to «Позвать официанта»: everything of the shift.
 *
 * The bar tablet also takes the hookahs: drinks on the left, hookah orders and
 * the guests' hookah calls (coals, too harsh…) on the right. Hookahs have
 * sounds of their own, so the bar tells them apart without looking.
 *
 * Sound does not depend on one channel: the live channel and web push alert
 * right away, and the 5-second refresh beeps by itself for anything they
 * missed (new ticket, cancellation, hookah call), plus its own reminder while
 * a ticket waits. One gate below makes sure each event beeps once. With no
 * shift open the refresh slows to once a minute: the server announces the
 * opening on the live channel.
 *
 * The order and its sound arrive together: an alert from the server fetches
 * fresh data at once and sounds when the order is on screen (or after 3 s at
 * the latest, if the data can't be fetched).
 */

type WakeLockSentinelLike = {
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
};

// The server reminds every TICKET_REMINDER_MINUTES (2, server env) on its own
// tick. The screen's own reminder is the fallback for when that reminder does
// not arrive, so it waits a bit longer and never doubles a server reminder:
// keep it above the server's interval plus its tick if either is raised.
const FALLBACK_REMINDER_MS = 165_000;
// A cancellation heard from the server covers what the refresh sees this long.
const CANCEL_MATCH_MS = 30_000;
// No open shift: the refresh is only the fallback for the live channel.
const NO_SHIFT_POLL_MS = 60_000;
// A ticket notification this old has done its job once the order is on screen.
const SEEN_NOTIFICATION_MS = 10_000;

/** The ticket / call id inside a server alert tag. */
function idFromTag(tag: string | null | undefined, prefix: string) {
  if (!tag || !tag.startsWith(prefix)) return null;
  return tag.slice(prefix.length).split(":")[0] || null;
}

/** The ticket id behind an alert tag: new / reminder, cancellation (server or refresh). */
function ticketIdFromTag(tag: string | null | undefined) {
  return idFromTag(tag, "ticket:") ?? idFromTag(tag, "ticket_cancel:") ?? idFromTag(tag, "poll_cancel:");
}

/** Reminders are merged per half of the screen: a hookah never mutes the bar. */
const halfOf = (station: MenuSection | null | undefined) => (station === "HOOKAH" ? "HOOKAH" : "MAIN");

/** Part of a ticket moved to another table is a copy with a new id and these two kept. */
const originOf = (ticket: StationTicket) => `${ticket.createdAt}|${ticket.station}`;

function useScreenWakeLock() {
  useEffect(() => {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;

    let sentinel: WakeLockSentinelLike | null = null;
    let pending = false;
    let cancelled = false;
    let retryTimer: number | null = null;

    const acquire = async () => {
      if (cancelled || pending || sentinel || document.visibilityState !== "visible") return;
      pending = true;
      try {
        const next = await nav.wakeLock!.request("screen");
        if (cancelled) {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
        // Android drops the lock on its own (battery saver, a system dialog):
        // take it back as soon as the screen is ours again.
        next.addEventListener?.("release", () => {
          if (sentinel === next) sentinel = null;
          if (cancelled) return;
          if (retryTimer !== null) window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(() => void acquire(), 3000);
        });
      } catch {
        // not allowed right now (battery saver, no gesture) — the next
        // visibility change or tap tries again
      } finally {
        pending = false;
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    const onTap = () => void acquire();

    void acquire();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pointerdown", onTap);
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pointerdown", onTap);
      void sentinel?.release().catch(() => {});
    };
  }, []);
}

function sortForStation(tickets: StationTicket[]) {
  const time = (value: string | null) => (value ? new Date(value).getTime() : 0);
  // Not taken yet (kitchen) first, then what is being made, cancelled last.
  const rank = (ticket: StationTicket) => (waitsForAccept(ticket) ? 0 : ticket.status === "CANCELLED" ? 2 : 1);
  return tickets
    // SERVED («Готово») tickets are done as far as the station is concerned.
    .filter((ticket) => ticket.status === "NEW" || ticket.status === "ACCEPTED" || ticket.status === "CANCELLED")
    .sort((a, b) => {
      const r = rank(a) - rank(b);
      if (r !== 0) return r;
      if (a.status === "CANCELLED") return time(b.cancelledAt) - time(a.cancelledAt);
      return time(a.createdAt) - time(b.createdAt);
    });
}

export default function StaffStationPage() {
  const router = useRouter();
  const { staff, clear } = useStaffSession();
  const { push } = useToast();

  const [tickets, setTickets] = useState<StationTicket[]>([]);
  const [calls, setCalls] = useState<StaffCall[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [noShift, setNoShift] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // «По готовности»: the dish whose «Готово» is being sent.
  const [itemBusyId, setItemBusyId] = useState<string | null>(null);
  // «Позвать официанта»: called and waiting / someone is coming.
  const [stationCall, setStationCall] = useState<StationCallState>(null);
  const [calling, setCalling] = useState(false);
  const [etaTarget, setEtaTarget] = useState<EtaTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Sound on at once where allowed, else at the next tap (see useArmedSound).
  const { soundOn, rearm } = useArmedSound(isAudioArmed);
  const [now, setNow] = useState(() => Date.now());

  useScreenWakeLock();

  // Louder, longer alerts — on this screen only, waiter phones keep theirs.
  useEffect(() => {
    setStationAlertProfile(true);
    return () => setStationAlertProfile(false);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 3000);
    return () => window.clearInterval(timer);
  }, []);

  /* ---- one gate for every sound: live channel, push and the refresh ---- */

  // What already beeped: new:<ticket>, cancel:<ticket>, call:<call>, tag:<server tag>.
  const heardRef = useRef(new Map<string, number>());
  // Cancellations the refresh found before the server's alert arrived.
  const polledCancelRef = useRef(new Map<string, number>());
  // Last reminder per half of the screen (bar / hookahs).
  const lastReminderRef = useRef<Record<string, number>>({});
  // What the latest refresh shows (also tells which half an alert is about).
  const ticketsRef = useRef<StationTicket[]>([]);

  /** Hookah or not: from the server's alert, else from the ticket on screen. */
  const stationOf = useCallback(
    (kind: StaffAlertKind, tag: string | undefined, hint: MenuSection | null | undefined): MenuSection | null => {
      if (hint) return hint;
      // Calls reach a station only when it takes the hookahs.
      if (kind === "CALL_CREATED" || idFromTag(tag, "call_new:")) return "HOOKAH";
      const ticketId = ticketIdFromTag(tag);
      return (ticketId && ticketsRef.current.find((t) => t.id === ticketId)?.station) || null;
    },
    []
  );

  // While the screen is off the lock-screen notification does the job.
  const sound = useCallback(
    (kind: StaffAlertKind, tag: string | undefined, tableCode: string | null, station: MenuSection | null) => {
      if (document.visibilityState !== "visible") return;
      fireInAppAlert({ kind, tag, tableCode, station });
    },
    []
  );

  // Server alerts wait for the refresh that puts their order on screen; the
  // order then says whether this is a hookah.
  const playQueued = useCallback(
    (p: QueuedSound) => sound(p.kind, p.tag, p.table, stationOf(p.kind, p.tag, p.station)),
    [sound, stationOf]
  );
  const { queueSound, flushSounds } = useQueuedSounds(playQueued);

  const pruneHeard = useCallback((at: number) => {
    for (const [key, ts] of heardRef.current) if (at - ts > HEARD_TTL_MS) heardRef.current.delete(key);
    for (const [key, ts] of polledCancelRef.current) if (at - ts > CANCEL_MATCH_MS) polledCancelRef.current.delete(key);
  }, []);

  const onServerAlert = useCallback(
    (
      kind: string | null | undefined,
      tag: string | null | undefined,
      tableCode: string | null | undefined,
      stationHint?: MenuSection | null
    ) => {
      if (!isAlertKind(kind)) return;
      const at = Date.now();
      pruneHeard(at);
      const heard = heardRef.current;
      const table = tableCode ?? null;
      const hint = stationHint ?? null;

      if (kind === "TICKET_REMINDER") {
        // The waiting ticket is already on screen: its half is known now.
        const station = stationOf(kind, tag ?? undefined, hint);
        const half = halfOf(station);
        if (at - (lastReminderRef.current[half] ?? 0) < REMINDER_MERGE_MS) return;
        lastReminderRef.current[half] = at;
        sound(kind, tag ?? `station-reminder:${half}:${at}`, table, station);
        return;
      }

      if (kind === "TICKET_CANCELLED") {
        // Live channel and push carry the same tag: one sound for both.
        if (tag) {
          if (heard.has(`tag:${tag}`)) return;
          heard.set(`tag:${tag}`, at);
        }
        const ticketId = idFromTag(tag, "ticket_cancel:");
        if (ticketId) {
          heard.set(`cancel:${ticketId}`, at);
          const polled = polledCancelRef.current.get(ticketId);
          if (polled !== undefined && at - polled < CANCEL_MATCH_MS) {
            polledCancelRef.current.delete(ticketId);
            return;
          }
        }
        queueSound(kind, tag ?? `ticket_cancel:${at}`, table, hint);
        return;
      }

      const ticketId = kind === "TICKET_NEW" ? idFromTag(tag, "ticket:") : null;
      const callId = idFromTag(tag, "call_new:");
      const key = ticketId ? `new:${ticketId}` : callId ? `call:${callId}` : tag ? `tag:${tag}` : null;
      if (key) {
        if (heard.has(key)) return;
        heard.set(key, at);
      }
      queueSound(kind, tag ?? undefined, table, hint);
    },
    [pruneHeard, queueSound, sound, stationOf]
  );

  // What the previous refresh saw; null until the first one (nothing to
  // compare with yet — tickets already waiting get the reminder).
  const snapshotRef = useRef<{
    tickets: Map<string, { status: string; cancels: number }>;
    origins: Set<string>;
  } | null>(null);
  const callIdsRef = useRef<Set<string> | null>(null);

  const noticeTickets = useCallback(
    (next: StationTicket[]) => {
      const prev = snapshotRef.current;
      snapshotRef.current = {
        tickets: new Map(next.map((t) => [t.id, { status: t.status, cancels: t.cancellations.length }])),
        origins: new Set(next.map(originOf)),
      };
      ticketsRef.current = next;
      if (!prev) return;

      const at = Date.now();
      pruneHeard(at);
      const heard = heardRef.current;

      for (const ticket of next) {
        const before = prev.tickets.get(ticket.id);
        const table = ticket.table.code;

        if (!before && ticket.status === "NEW") {
          // Split off to another table («Перенести»): not a new order.
          if (prev.origins.has(originOf(ticket))) continue;
          const key = `new:${ticket.id}`;
          if (heard.has(key)) continue;
          heard.set(key, at);
          sound("TICKET_NEW", `ticket:${ticket.id}`, table, ticket.station);
          continue;
        }

        const cancelled = before
          ? ticket.cancellations.length > before.cancels || (ticket.status === "CANCELLED" && before.status !== "CANCELLED")
          : ticket.status === "CANCELLED";
        if (!cancelled) continue;

        const last = heard.get(`cancel:${ticket.id}`);
        if (last !== undefined && at - last < CANCEL_MATCH_MS) continue;
        heard.set(`cancel:${ticket.id}`, at);
        polledCancelRef.current.set(ticket.id, at);
        sound("TICKET_CANCELLED", `poll_cancel:${ticket.id}:${ticket.cancellations.length}`, table, ticket.station);
      }
    },
    [pruneHeard, sound]
  );

  const noticeCalls = useCallback(
    (next: StaffCall[]) => {
      const prev = callIdsRef.current;
      callIdsRef.current = new Set(next.map((call) => call.id));
      if (!prev) return;

      const at = Date.now();
      for (const call of next) {
        if (prev.has(call.id)) continue;
        const key = `call:${call.id}`;
        if (heardRef.current.has(key)) continue;
        heardRef.current.set(key, at);
        sound("CALL_CREATED", `call_new:${call.id}`, call.table.code, "HOOKAH");
      }
    },
    [sound]
  );

  // Fallback reminder: the server's reminder normally comes every 2 minutes
  // and keeps this one quiet; if it stops arriving, the screen reminds itself.
  // Only for what waits for «Принять» (the kitchen) — the bar and the hookahs
  // have no such step and are never reminded.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const at = Date.now();
      const overdue = ticketsRef.current.filter(
        (ticket) => waitsForAccept(ticket) && at - new Date(ticket.createdAt).getTime() >= FALLBACK_REMINDER_MS
      );
      const halves = new Map(overdue.map((ticket) => [halfOf(ticket.station), ticket.station] as const));
      for (const [half, station] of halves) {
        if (at - (lastReminderRef.current[half] ?? 0) < FALLBACK_REMINDER_MS) continue;
        lastReminderRef.current[half] = at;
        sound("TICKET_REMINDER", `station-reminder:${half}:${at}`, null, station);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [sound]);

  const sections = useMemo(() => stationSectionsOfRole(staff?.role), [staff?.role]);
  // The bar tablet: drinks on the left, hookahs on the right.
  const split = sections.length > 1;
  const answersCalls = sections.includes("HOOKAH");
  // The station joins the open shift by itself, so the manager sees the
  // kitchen / bar / hookah-zone iPads in «В смене»: once per shift.
  const joinedShiftRef = useRef<string | null>(null);

  // Refreshes may overlap (regular poll + one right after an alert): a slower,
  // older answer never overwrites a newer one.
  const loadSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const seq = ++loadSeqRef.current;
    const startedAt = Date.now();
    const fetchOpts = opts?.fresh ? { fresh: true } : undefined;
    const [result, callsResult] = await Promise.all([
      listTickets("active", fetchOpts),
      answersCalls ? listCalls("NEW", fetchOpts) : Promise.resolve(null),
    ]);
    if (seq < appliedSeqRef.current) return;
    appliedSeqRef.current = seq;
    setLoaded(true);
    if (callsResult?.ok) {
      noticeCalls(callsResult.data.calls);
      setCalls(callsResult.data.calls);
    }

    if (!result.ok) {
      if (isNoShift(result)) {
        joinedShiftRef.current = null;
        // No shift yet: whatever shows up once it opens is new.
        noticeTickets([]);
        if (answersCalls && !callIdsRef.current) callIdsRef.current = new Set();
        setNoShift(true);
        setTickets([]);
        setErr(null);
        flushSounds(startedAt);
        return;
      }
      // The login belongs to another venue: to the login screen.
      if (result.status === 409 && result.code === "STAFF_BRANCH_MISMATCH") {
        notifyStaffUnauthorized();
        return;
      }
      setErr(result.error);
      // No answer: the poll backs off.
      if (isNoAnswer(result)) throw new Error(result.error);
      return;
    }

    setNoShift(false);
    setErr(null);
    noticeTickets(result.data.tickets);
    setTickets(result.data.tickets);
    setStationCall(result.data.stationCall);
    // The order is on screen now — and its alert sounds with it.
    flushSounds(startedAt);
    if (document.visibilityState === "visible") void closeSeenTicketNotifications(SEEN_NOTIFICATION_MS);

    // A server that sends the shift id: a shift closed and opened again in
    // between is joined again; without it, once until "no shift" is seen.
    const shiftKey =
      "shiftId" in result.data && typeof result.data.shiftId === "string" ? result.data.shiftId : "open";
    if (joinedShiftRef.current !== shiftKey) {
      joinedShiftRef.current = shiftKey;
      void joinShift().then((r) => {
        if (!r.ok && joinedShiftRef.current === shiftKey) joinedShiftRef.current = null;
      });
    }
  }, [answersCalls, flushSounds, noticeCalls, noticeTickets]);

  usePolling(() => load(), {
    activeMs: noShift ? NO_SHIFT_POLL_MS : 5000,
    idleMs: noShift ? NO_SHIFT_POLL_MS : 15000,
    // Orders sent during an outage show up within 15 s of it ending (the live
    // channel reloads at once when it reconnects).
    maxBackoffMs: 15000,
    immediate: true,
    enabled: !!staff,
  });

  // Right after an alert: a new request (never one that left before the
  // change, never stuck behind a hung one). One at a time, plus one queued.
  const freshBusyRef = useRef(false);
  const freshAgainRef = useRef(false);
  const refreshNow = useCallback(
    function refresh() {
      if (freshBusyRef.current) {
        freshAgainRef.current = true;
        return;
      }
      freshBusyRef.current = true;
      void load({ fresh: true })
        .catch(() => {})
        .finally(() => {
          freshBusyRef.current = false;
          if (freshAgainRef.current) {
            freshAgainRef.current = false;
            refresh();
          }
        });
    },
    [load]
  );

  // Back on screen after sleep: fresh data at once.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshNow]);

  // Alerts arrive role-filtered from the server: new ticket, reminder, cancel.
  useStaffEvents((e) => {
    onServerAlert(e.kind, e.tag, e.tableCode, e.station);
    refreshNow();
  });
  const onPush = useCallback(
    (p: { kind?: string; tag?: string; tableCode?: string | null; station?: MenuSection | null; opened?: boolean }) => {
      if (!p.opened) onServerAlert(p.kind, p.tag, p.tableCode, p.station);
      refreshNow();
    },
    [onServerAlert, refreshNow]
  );
  useStaffPushEvents(onPush);

  const visible = useMemo(() => sortForStation(tickets), [tickets]);
  const waiting = visible.filter(waitsForAccept).length;
  const cooking = visible.filter(isBeingMade).length;

  const run = async (ticket: StationTicket, action: "accept" | "ready") => {
    setBusyId(ticket.id);
    const result = await moveTicket(ticket.id, action);
    setBusyId(null);
    if (!result.ok) push({ kind: "error", title: "Ошибка", message: result.error });
    await load({ fresh: true }).catch(() => {});
  };

  // «По готовности»: one dish is ready — the waiters hear it.
  const readyItem = async (ticket: StationTicket, itemId: string) => {
    setItemBusyId(itemId);
    const result = await markTicketItemReady(ticket.id, itemId);
    setItemBusyId(null);
    if (!result.ok) push({ kind: "error", title: "Ошибка", message: result.error });
    await load({ fresh: true }).catch(() => {});
  };

  // «Позвать официанта»: every waiter and the manager hear it.
  const callWaiter = async () => {
    if (calling) return;
    setCalling(true);
    const result = await callWaiterFromStation();
    setCalling(false);
    if (!result.ok) {
      push({ kind: "error", title: "Не получилось позвать", message: result.error });
      return;
    }
    push({ kind: "success", title: "Официанта позвали" });
    await load({ fresh: true }).catch(() => {});
  };

  const acceptCall = async (call: StaffCall) => {
    setBusyId(call.id);
    setCalls((current) => current.filter((c) => c.id !== call.id));
    const result = await updateCallStatus(call.id, "DONE");
    setBusyId(null);
    if (!result.ok) push({ kind: "error", title: "Ошибка", message: result.error });
    await load({ fresh: true }).catch(() => {});
  };

  const sortedCalls = [...calls].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const logout = async () => {
    if (!window.confirm("Выйти из аккаунта станции? Заказы перестанут приходить на этот экран.")) return;
    await unsubscribePushOnLogout();
    await staffLogout();
    clear();
    router.replace("/staff/login");
  };

  const callCard = (call: StaffCall) => {
    const mins = Math.max(0, Math.floor((now - new Date(call.createdAt).getTime()) / 60000));
    return (
      <div key={call.id} className="flex flex-col rounded-3xl border border-amber-400/50 bg-amber-400/[0.07] p-3.5">
        <div className="flex items-start justify-between gap-2">
          <span className="text-2xl font-bold text-white">Стол {call.table.code}</span>
          <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-sm font-semibold text-white/70">
            {mins < 1 ? "сейчас" : `${mins} мин`}
          </span>
        </div>
        <div className="mt-2 text-lg font-semibold text-amber-100">{call.message || "Нужен кальянщик"}</div>
        <div className="mt-auto pt-3">
          <button
            type="button"
            disabled={busyId === call.id}
            onClick={() => void acceptCall(call)}
            className="h-14 w-full rounded-xl bg-white text-lg font-semibold text-black transition active:scale-[0.99] disabled:opacity-50"
          >
            Принять
          </button>
        </div>
      </div>
    );
  };

  const ticketCard = (ticket: StationTicket) => (
    <TicketCard
      key={ticket.id}
      ticket={ticket}
      now={now}
      size="lg"
      // The kitchen reads dish names in Czech; the bar and the hookah zone as before.
      czechNames={staff?.role === "KITCHEN"}
      action={
        waitsForAccept(ticket)
          ? {
              label: "Принять",
              tone: "primary",
              busy: busyId === ticket.id,
              onClick: () => void run(ticket, "accept"),
            }
          : isBeingMade(ticket)
          ? {
              // «По готовности»: whatever is still cooking, all at once.
              label: ticket.byReadiness ? "Всё готово" : "Готово",
              tone: "accent",
              busy: busyId === ticket.id,
              onClick: () => void run(ticket, "ready"),
            }
          : null
      }
      onItemReady={ticket.byReadiness ? (line) => void readyItem(ticket, line.id) : undefined}
      itemBusyId={itemBusyId}
      // Busy hours: «Выдача через 10–40 мин», the waiter sees it too.
      onEta={() =>
        setEtaTarget({ ticketId: ticket.id, tableCode: ticket.table.code, current: ticket.etaMinutes ?? null })
      }
    />
  );

  /** One half of the bar tablet: its own title, counters, calls and orders. */
  const half = (props: {
    title: string;
    hookah: boolean;
    list: StationTicket[];
    callList: StaffCall[];
    empty: string;
  }) => {
    const newCount = props.list.filter(waitsForAccept).length;
    const makingCount = props.list.filter(isBeingMade).length;
    return (
      <section
        data-half={props.hookah ? "hookah" : "bar"}
        className={`min-w-0 rounded-3xl border p-3 ${
          props.hookah ? "border-amber-400/25 bg-amber-400/[0.03]" : "border-white/10 bg-white/[0.02]"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 className={`text-xl font-bold uppercase tracking-[0.12em] ${props.hookah ? "text-amber-200" : "text-white"}`}>
            {props.title}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {newCount > 0 ? (
              <span className="animate-pulse rounded-full bg-red-500/25 px-3 py-1 text-sm font-semibold text-red-100">
                Не приняты: {newCount}
              </span>
            ) : null}
            <span className="rounded-full bg-white/10 px-3 py-1 text-sm font-semibold text-white/75">
              Готовятся: {makingCount}
            </span>
          </div>
        </div>

        {props.callList.length > 0 ? (
          <div className="mt-3">
            <div className="px-1 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/45">
              Вызовы · {props.callList.length}
            </div>
            <div className="mt-2 grid grid-cols-1 gap-3 min-[1700px]:grid-cols-2">{props.callList.map(callCard)}</div>
          </div>
        ) : null}

        {props.list.length > 0 ? (
          <div className="mt-3 grid grid-cols-1 gap-3 min-[1700px]:grid-cols-2">{props.list.map(ticketCard)}</div>
        ) : null}

        {loaded && !noShift && !err && props.list.length === 0 && props.callList.length === 0 ? (
          <div className="py-12 text-center text-lg text-white/40">{props.empty}</div>
        ) : null}
      </section>
    );
  };

  return (
    <div className="min-h-dvh bg-[#07070a] text-white">
      <div className={`staff-safe mx-auto ${split ? "max-w-[1800px]" : "max-w-[1400px]"}`}>
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] tracking-[0.18em] text-white/40">
              LOFT№8 · {shortVenueName(staff?.venueName)}
            </div>
            <h1 className="text-2xl font-bold">{stationScreenTitle(staff?.role)}</h1>
          </div>

          <div className="flex items-center gap-2">
            {/* The bar tablet counts each half on its own. */}
            {!split && waiting > 0 ? (
              <span className="animate-pulse rounded-full bg-red-500/25 px-3 py-1 text-sm font-semibold text-red-100">
                Не приняты: {waiting}
              </span>
            ) : null}
            {!split ? (
              <span className="rounded-full bg-white/10 px-3 py-1 text-sm font-semibold text-white/75">
                Готовятся: {cooking}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => void logout()}
              className="h-9 rounded-xl border border-white/10 px-3 text-xs font-semibold text-white/60"
            >
              Выйти
            </button>
          </div>
        </header>

        {!soundOn ? (
          <button
            type="button"
            onClick={rearm}
            className="mt-3 h-12 w-full rounded-xl bg-amber-400 text-base font-semibold text-black"
          >
            Коснитесь экрана, чтобы включить звук
          </button>
        ) : null}

        <div className="mt-3">
          <NotificationSetup />
        </div>

        {noShift ? (
          <div className="mt-6 rounded-3xl border border-amber-400/30 bg-amber-400/10 p-4 text-amber-100">
            Смена не открыта. Заказы появятся, когда менеджер откроет смену.
          </div>
        ) : null}

        {err ? (
          <div className="mt-4 rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">{err}</div>
        ) : null}

        {split ? (
          // Bar on the left, hookahs (orders + hookah calls) on the right.
          <div className="mt-4 grid grid-cols-1 items-start gap-3 min-[560px]:grid-cols-2">
            {half({
              title: "Бар",
              hookah: false,
              list: visible.filter((ticket) => ticket.station !== "HOOKAH"),
              callList: [],
              empty: "Заказов нет",
            })}
            {half({
              title: "Кальяны",
              hookah: true,
              list: visible.filter((ticket) => ticket.station === "HOOKAH"),
              callList: sortedCalls,
              empty: "Кальянов нет",
            })}
          </div>
        ) : (
          <>
            {sortedCalls.length > 0 ? (
              <section className="mt-4">
                <div className="px-1 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/45">
                  Вызовы · {sortedCalls.length}
                </div>
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">{sortedCalls.map(callCard)}</div>
              </section>
            ) : null}

            {loaded && !noShift && !err && visible.length === 0 && sortedCalls.length === 0 ? (
              <div className="mt-16 text-center text-lg text-white/40">Заказов нет</div>
            ) : null}

            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">{visible.map(ticketCard)}</div>
          </>
        )}

        <EtaSheet
          target={etaTarget}
          large
          onClose={() => setEtaTarget(null)}
          onDone={() => {
            setEtaTarget(null);
            void load({ fresh: true }).catch(() => {});
          }}
        />

        {/* Room for the «Позвать официанта» button, so it never hides a card. */}
        <div className="h-24" aria-hidden />
      </div>

      {/* «История» and «Позвать официанта»: bottom corner, always at hand. */}
      {!noShift ? (
        <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-[max(1rem,env(safe-area-inset-right))] z-40 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="flex h-16 items-center gap-2 rounded-2xl border border-white/20 bg-[#1b1b22] px-4 text-lg font-semibold text-white/85 shadow-2xl shadow-black/60 transition active:scale-[0.98]"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            История
          </button>
          <button
            type="button"
            disabled={calling}
            onClick={() => void callWaiter()}
            className={[
              "flex h-16 items-center gap-2.5 rounded-2xl px-5 text-lg font-semibold shadow-2xl shadow-black/60 transition active:scale-[0.98] disabled:opacity-60",
              stationCall?.waitingSince
                ? "bg-amber-400 text-black"
                : stationCall?.comingAt
                ? "bg-emerald-400 text-black"
                : "border border-white/20 bg-[#1b1b22] text-white",
            ].join(" ")}
          >
            <svg aria-hidden viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" strokeLinecap="round" />
            </svg>
            {/* Called and waiting: the same words, the colour says it (amber). */}
            {calling
              ? "Зовём…"
              : stationCall?.comingAt
              ? stationCall.comingRole === "MANAGER"
                ? "Менеджер идёт"
                : "Официант идёт"
              : "Позвать официанта"}
          </button>
        </div>
      ) : null}

      {historyOpen ? (
        <TicketHistorySheet
          large
          czechNames={staff?.role === "KITCHEN"}
          showStation={split}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
    </div>
  );
}

