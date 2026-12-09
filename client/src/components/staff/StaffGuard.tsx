"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useStaffSession } from "@/providers/staffSession";
import { homeForRole, isStationRole } from "@/lib/staffRoles";
import { getStaffMe, isStaffLoggedOut, LIST_TIMEOUT_MS, STAFF_UNAUTHORIZED_EVENT } from "@/lib/staffApi";
import { ensureServiceWorker } from "@/lib/pushPlatform";
import { rebindPushIfPossible } from "@/lib/staffPush";
import { setStaffVenueSlug } from "@/lib/venue";

// Register the SW once per app launch (not only when the user taps "enable"):
// without an active registration a rotated subscription can never be repaired
// and push dies silently.
let serviceWorkerReady: Promise<ServiceWorkerRegistration | null> | null = null;
function serviceWorkerOnce() {
  if (!serviceWorkerReady) serviceWorkerReady = ensureServiceWorker().catch(() => null);
  return serviceWorkerReady;
}

// No answer (Wi-Fi gone, backend waking up): try again, a bit later each time.
const RETRY_MAX_MS = 30_000;

export function StaffGuard({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);
  const { clear, setStaff } = useStaffSession();
  const [ready, setReady] = useState(false);

  // Each run is cancelled by its own cleanup. A run-once ref here left the
  // screen on «Проверяем доступ…» whenever the effect was re-run (React
  // re-mount right after the login redirect): the first run was cancelled and
  // the second never started.
  useEffect(() => {
    let cancelled = false;
    let settled = false;
    let running = false;
    let failures = 0;
    let timer: number | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    async function run() {
      if (cancelled || settled || running) return;
      running = true;
      clearTimer();
      const r = await getStaffMe({ timeoutMs: LIST_TIMEOUT_MS, fresh: true });
      running = false;
      if (cancelled || settled) return;

      if (!r.ok) {
        // Signed out for real: to the login screen.
        if (isStaffLoggedOut(r)) {
          settled = true;
          clear();
          router.replace("/staff/login");
          return;
        }
        // No connection / server error: keep «Проверяем доступ…» and retry —
        // a station tablet must never drop to the login over a Wi-Fi hiccup.
        failures += 1;
        timer = window.setTimeout(() => {
          timer = null;
          void run();
        }, Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(failures, 5)));
        return;
      }

      settled = true;

      if (r.data.staff.venueSlug) {
        setStaffVenueSlug(r.data.staff.venueSlug);
      }
      setStaff(r.data.staff);

      // A station iPad lives on its station screen; everyone else never sees it.
      const onStationScreen = pathnameRef.current.startsWith("/staff/station");
      if (isStationRole(r.data.staff.role) !== onStationScreen) {
        router.replace(homeForRole(r.data.staff.role));
        return;
      }

      setReady(true);

      // Bind this device's push subscription to the account — in the
      // background, the screen doesn't wait for it.
      void serviceWorkerOnce()
        .then((reg) => rebindPushIfPossible(reg))
        .catch(() => {});
    }

    // Back online / back on screen while still checking: try at once.
    const retryNow = () => {
      if (cancelled || settled) return;
      void run();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retryNow();
    };

    window.addEventListener("online", retryNow);
    document.addEventListener("visibilitychange", onVisible);
    void run();

    return () => {
      cancelled = true;
      clearTimer();
      window.removeEventListener("online", retryNow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, clear, setStaff]);

  // Any staff request answered 401: the login is gone — to the login screen.
  useEffect(() => {
    const onUnauthorized = () => {
      clear();
      router.replace("/staff/login");
    };
    window.addEventListener(STAFF_UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(STAFF_UNAUTHORIZED_EVENT, onUnauthorized);
  }, [clear, router]);

  if (!ready) {
    return (
      <div className="staff-safe min-h-dvh bg-[#07070a]">
        <div className="mx-auto max-w-md rounded-3xl border border-white/10 bg-white/[0.05] p-3.5 text-sm text-white">
          <div className="font-semibold">Персонал</div>
          <div className="mt-2 text-white/60">Проверяем доступ…</div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
