"use client";

import React from "react";
import { useSession } from "@/providers/session";
import { useI18n } from "@/providers/i18n";

export function RequireTable({ children }: { children: React.ReactNode }) {
  const { isCz } = useI18n();

  const { tableCode, sessionReady, sessionError, restoreFailed, restoring, restoreSession } = useSession();

  if (sessionReady) {
    return <>{children}</>;
  }

  // No table / no visit: the app opens only from the table's QR code.
  if (!tableCode && sessionError) {
    return (
      <div className="mx-auto max-w-md p-4">
        <div className="rounded-3xl border border-white/10 bg-white/6 p-4 text-center backdrop-blur-xl shadow-[0_8px_28px_rgba(0,0,0,0.4)]">
          <div className="text-sm font-semibold text-white">
            {isCz ? "Naskenujte QR kód na stole" : "Scan the QR code on your table"}
          </div>
          <div className="mt-2 text-xs text-white/70">
            {isCz
              ? "Aplikace se otevře po naskenování QR kódu u vás na stole."
              : "The app opens after you scan the QR code at your table."}
          </div>
        </div>
      </div>
    );
  }

  // Restoring the visit (a plain tab switch never gets here: nothing flashes).
  return (
    <div className="mx-auto max-w-md px-4 pb-28 pt-5">
      <div className="flex min-h-[40vh] items-start justify-center pt-10">
        <div className="flex flex-col items-center">
          <img
            src="/logo.svg"
            alt="LOFT№8"
            className="h-12 w-12 animate-pulse opacity-90"
          />
          <div className="mt-3 text-sm font-medium text-white/85">{isCz ? "Načítání" : "Loading"}</div>
          <div className="mt-1 text-xs text-white/50">
            {isCz ? "Obnovujeme relaci vašeho stolu…" : "Restoring your table session…"}
          </div>
          {restoreFailed ? (
            // No answer from the server: the visit is retried on its own; the guest may hurry it.
            <div className="mt-4 text-center text-xs text-white/60">
              {isCz ? "Nepodařilo se spojit se serverem." : "Couldn't reach the server."}{" "}
              <button
                type="button"
                // Already trying again (on its own or after a tap): wait for it.
                disabled={restoring}
                onClick={() => void restoreSession()}
                className="font-semibold text-white underline underline-offset-4 disabled:no-underline disabled:opacity-60"
              >
                {restoring ? (isCz ? "Načítání…" : "Loading…") : isCz ? "Zkusit znovu" : "Try again"}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
