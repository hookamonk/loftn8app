"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { usePolling } from "@/lib/usePolling";
import { useGuestEvents } from "@/lib/useGuestEvents";
import { useSession } from "@/providers/session";
import { useToast, type ToastKind } from "@/providers/toast";
import { useI18n } from "@/providers/i18n";
import { useGuestNotifications } from "@/lib/guestNotifications";

type FeedTone = ToastKind;

export type GuestFeedOrder = {
  id: string;
  status: "NEW" | "ACCEPTED" | "IN_PROGRESS" | "DELIVERED" | "CANCELLED";
  comment: string | null;
  createdAt: string;
  updatedAt: string;
  totalCzk: number;
  step: number;
  statusTitle: string;
  statusDescription: string;
  statusTone: FeedTone;
  items: Array<{
    id: string;
    qty: number;
    comment: string | null;
    priceCzk: number;
    totalCzk: number;
    menuItem: { id: number; name: string; nameCs?: string | null };
  }>;
};

export type GuestFeedCall = {
  id: string;
  type: "WAITER" | "HOOKAH" | "BILL" | "HELP";
  typeLabel: string;
  status: "NEW" | "ACKED" | "DONE";
  message: string | null;
  createdAt: string;
  updatedAt: string;
  statusTitle: string;
  statusDescription: string;
  statusTone: FeedTone;
};

export type GuestFeedPayment = {
  id: string;
  sessionId: string | null;
  isMine: boolean;
  method: "CARD" | "CASH";
  methodLabel: string;
  useLoyalty: boolean;
  status: "PENDING" | "CONFIRMED" | "CANCELLED";
  createdAt: string;
  confirmedAt: string | null;
  billTotalCzk: number | null;
  amountCzk: number | null;
  loyaltyAppliedCzk: number;
  tipCzk: number;
  items: Array<{
    orderItemId: string;
    menuItemId: number;
    name: string;
    qty: number;
    unitPriceCzk: number;
    totalCzk: number;
    comment?: string;
    /** Czech dish name, when the bill snapshot has it. */
    nameCs?: string | null;
  }>;
  statusTitle: string;
  statusDescription: string;
  statusTone: FeedTone;
};

export type GuestFeedOrderRequest = {
  id: string;
  status: "NEW" | "ACKED" | "DONE";
  createdAt: string;
  updatedAt: string;
  statusTitle: string;
  statusDescription: string;
  statusTone: FeedTone;
};

export type GuestFeedHistory = {
  id: string;
  method: "CARD" | "CASH";
  methodLabel: string;
  amountCzk: number;
  tipCzk: number;
  closedAt: string;
  orderCount: number;
  itemCount: number;
  items: Array<{
    key: string;
    name: string;
    qty: number;
    totalCzk: number;
    comment?: string;
  }>;
};

export type GuestFeed = {
  currentSessionId: string;
  table: { id: number; code: string; label: string | null };
  totals: {
    orderedTotalCzk: number;
    confirmedPaidCzk: number;
    dueCzk: number;
  };
  loyalty: {
    availableCzk: number;
    pendingCzk: number;
    nextAvailableAt: string | null;
    cashbackPercent: number;
  };
  closure: {
    billFullyPaid: boolean;
  };
  orderRequest: GuestFeedOrderRequest | null;
  orders: GuestFeedOrder[];
  history: GuestFeedHistory[];
  calls: GuestFeedCall[];
  payments: GuestFeedPayment[];
};

type GuestFeedState = {
  feed: GuestFeed | null;
  loading: boolean;
  refresh: () => Promise<void>;
};

const Ctx = createContext<GuestFeedState | null>(null);

// The guest's visit is over (table closed, session gone): told by the server's
// error code / status, never by its English message.
const SESSION_END_CODES = new Set([
  "NO_GUEST_SESSION",
  "INVALID_GUEST_SESSION",
  "SESSION_NOT_FOUND",
  "SESSION_BRANCH_MISMATCH",
]);

function isSessionEnd(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || (error.code !== null && SESSION_END_CODES.has(error.code)));
}

// The menu needs the feed too: its "call the waiter" button shows the LIVE
// state of the request (sent → waiter on the way), not a local timer.
function isGuestSurface(pathname: string) {
  return (
    pathname === "/menu" ||
    pathname === "/cart" ||
    pathname === "/call" ||
    pathname === "/profile"
  );
}

export function GuestFeedProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { sessionReady, clearSession } = useSession();
  const { push } = useToast();
  const { isCz } = useI18n();
  const [feed, setFeed] = useState<GuestFeed | null>(null);
  const [loading, setLoading] = useState(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  // Asked to refresh while a refresh runs: one more right after it, so the
  // screen never stays on data read before the change.
  const dirtyRef = useRef(false);
  // The last feed seen, to tell a paid visit from one closed for another reason.
  const feedRef = useRef<GuestFeed | null>(null);
  useEffect(() => {
    feedRef.current = feed;
  }, [feed]);

  const enabled = sessionReady && isGuestSurface(pathname);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  const waitingForStaffOrder =
    enabled &&
    pathname === "/cart" &&
    Boolean(feed?.orderRequest && (feed.orderRequest.status === "NEW" || feed.orderRequest.status === "ACKED")) &&
    (feed?.orders?.length ?? 0) === 0;
  const hasActiveOrders = Boolean(
    feed?.orders?.some((order) => order.status === "NEW" || order.status === "ACCEPTED" || order.status === "IN_PROGRESS")
  );
  const hasActiveCalls = Boolean(feed?.calls?.some((call) => call.status === "NEW" || call.status === "ACKED"));
  const hasPendingPayments = Boolean(feed?.payments?.some((payment) => payment.status === "PENDING"));
  const hasActiveOrderRequest = Boolean(
    feed?.orderRequest && (feed.orderRequest.status === "NEW" || feed.orderRequest.status === "ACKED")
  );
  const liveActivity = enabled && (hasActiveOrderRequest || hasActiveOrders || hasActiveCalls || hasPendingPayments);

  /** One read of the feed. false: stop (the visit ended, or it failed). */
  const fetchFeed = useCallback(
    async (silent: boolean): Promise<boolean> => {
      try {
        const next = await api<{
          ok: true;
          currentSessionId: string;
          table: GuestFeed["table"];
          totals: GuestFeed["totals"];
          loyalty: GuestFeed["loyalty"];
          closure?: GuestFeed["closure"];
          orderRequest: GuestFeed["orderRequest"];
          orders: GuestFeed["orders"];
          history: GuestFeed["history"];
          calls: GuestFeed["calls"];
          payments: GuestFeed["payments"];
        }>("/guest/feed");

        // The guest left the table screens while it loaded: nothing to show.
        if (!enabledRef.current) return false;

        const nextFeed: GuestFeed = {
          currentSessionId: next.currentSessionId,
          table: next.table,
          totals: next.totals,
          loyalty: next.loyalty,
          closure: next.closure ?? { billFullyPaid: false },
          orderRequest: next.orderRequest,
          orders: next.orders,
          history: next.history,
          calls: next.calls,
          payments: next.payments,
        };

        feedRef.current = nextFeed;
        setFeed(nextFeed);
        return true;
      } catch (e: unknown) {
        if (isSessionEnd(e)) {
          // A visit only ends with a bill on it once that bill is paid.
          const last = feedRef.current;
          const paid = Boolean(
            last?.closure?.billFullyPaid ||
              last?.payments?.some((payment) => payment.status === "PENDING" || payment.status === "CONFIRMED")
          );
          setFeed(null);
          clearSession({ redirect: true, visitEnded: paid ? "paid" : "ended" });
        } else if (!silent) {
          setFeed(null);
        }
        return false;
      }
    },
    [clearSession]
  );

  const refresh = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!enabledRef.current) {
        setFeed(null);
        return;
      }

      // Already reading: read once more right after it (the running read may
      // have left before the change this refresh is for).
      if (inFlightRef.current) {
        dirtyRef.current = true;
        await inFlightRef.current;
        return;
      }

      const silent = opts?.silent ?? false;

      const run = (async () => {
        if (!silent) setLoading(true);
        try {
          let again = true;
          while (again) {
            dirtyRef.current = false;
            const ok = await fetchFeed(silent);
            again = ok && dirtyRef.current && enabledRef.current;
          }
        } finally {
          dirtyRef.current = false;
          if (!silent) setLoading(false);
          inFlightRef.current = null;
        }
      })();

      inFlightRef.current = run;
      await run;
    },
    [fetchFeed]
  );

  // SSE drives instant refreshes; polling is just a fallback for dropped
  // connections, so the intervals can be relaxed.
  const { tick } = usePolling(() => refresh({ silent: true }), {
    enabled,
    activeMs: liveActivity ? 5000 : 15000,
    idleMs: liveActivity ? 12000 : 30000,
    immediate: false,
  });

  // Instant updates: refresh the feed the moment the server pings this table.
  useGuestEvents(
    () => {
      void refresh({ silent: true });
    },
    { enabled }
  );

  // A push for this guest arrived while the app is open (the service worker
  // posts GUEST_PUSH): fresh feed at once, silently — the in-app notice comes
  // from the feed itself.
  useEffect(() => {
    if (!enabled) return;
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null;
      if (!data || data.type !== "GUEST_PUSH") return;
      void refresh({ silent: true });
    };

    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    if (!waitingForStaffOrder && !liveActivity) return;
    void tick();
  }, [enabled, waitingForStaffOrder, liveActivity, tick]);

  useEffect(() => {
    if (!enabled) {
      setFeed(null);
      return;
    }

    void refresh();
  }, [enabled]);

  // In-app notices the moment staff act: waiter on the way, order ready,
  // payment confirmed… Shown a bit longer than a regular toast.
  useGuestNotifications(feed, isCz, (notice) => {
    push({ kind: notice.kind, title: notice.title, message: notice.message }, 5000);
  });

  const value = useMemo(() => ({ feed, loading, refresh }), [feed, loading, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useGuestFeed() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useGuestFeed must be used within GuestFeedProvider");
  return ctx;
}
