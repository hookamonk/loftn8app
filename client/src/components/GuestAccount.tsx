"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { disableGuestPushOnLogout } from "@/lib/guestPush";
import { forgetLastEmail } from "@/lib/guestFlow";
import { getStoredVenueSlug, getVenueName, getVenueShortName, resolveVenueSlug, setVenueSlug } from "@/lib/venue";
import { errorCode, guestErrorText } from "@/lib/guestErrors";
import { useAuth } from "@/providers/auth";
import { useI18n } from "@/providers/i18n";
import { useToast } from "@/providers/toast";
import { useSession } from "@/providers/session";
import { useEscapeToClose } from "@/lib/useModalA11y";
import type { AccountOverviewResponse } from "@/types";

/**
 * The guest's whole account on one short screen: the card, three rows and
 * sign-out. Anything longer than a row (profile, password, receipts) opens in
 * a sheet over the screen, so the account itself never grows.
 *
 * Shared by the «Profil» tab (guest at a table) and /cabinet (no table).
 */

type SheetMode = "profile" | "password" | "receipts";

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "") + (words[1]?.[0] ?? "")).toUpperCase() || "—";
}

/** Grouped so the number reads like a real loyalty card. */
function formatCardNumber(value: string) {
  return (value.match(/.{1,3}/g) ?? [value]).join(" ");
}

function methodText(method: "CARD" | "CASH", isCz: boolean) {
  if (method === "CASH") return isCz ? "Hotově" : "Cash";
  return isCz ? "Kartou" : "Card";
}

function Field({
  label,
  value,
  onChange,
  type = "text",
  autoComplete,
  readOnly,
}: {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  type?: string;
  autoComplete?: string;
  /** Shown, not editable. */
  readOnly?: boolean;
}) {
  return (
    <label
      className={[
        "block rounded-xl border border-white/10 px-3.5 py-2",
        readOnly ? "bg-transparent" : "bg-black/25 focus-within:border-white/25",
      ].join(" ")}
    >
      <div className="text-[10px] uppercase tracking-[0.14em] text-white/35">{label}</div>
      <input
        value={value}
        type={type}
        autoComplete={autoComplete}
        readOnly={readOnly}
        onChange={readOnly ? undefined : (event) => onChange?.(event.target.value)}
        className={`mt-0.5 h-6 w-full bg-transparent text-sm outline-none ${readOnly ? "text-white/55" : "text-white"}`}
      />
    </label>
  );
}

function Sheet({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { isCz } = useI18n();
  const titleId = useId();
  useEscapeToClose(open, onClose);
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[95] flex items-end justify-center bg-black/70 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-3xl border border-white/10 bg-[#0d0d0d] p-4 shadow-[0_30px_120px_rgba(0,0,0,0.7)]"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div id={titleId} className="text-sm font-semibold text-white">
            {title}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isCz ? "Zavřít" : "Close"}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-white/10 bg-white/[0.06] text-sm text-white/60 transition hover:text-white"
          >
            ✕
          </button>
        </div>

        <div className="mt-3 max-h-[68vh] overflow-y-auto pr-0.5">{children}</div>
      </div>
    </div>
  );
}

function Row({
  label,
  value,
  onClick,
  disabled,
  muted,
}: {
  label: string;
  value?: string;
  onClick: () => void;
  disabled?: boolean;
  muted?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition hover:bg-white/[0.03] disabled:opacity-40"
    >
      <span className={`text-sm font-medium ${muted ? "text-white/60" : "text-white"}`}>{label}</span>
      <span className="flex shrink-0 items-center gap-2 text-xs text-white/40">
        {value}
        <span className="text-base leading-none text-white/25">›</span>
      </span>
    </button>
  );
}

const btnPrimary =
  "h-11 w-full rounded-xl bg-white text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-40";
const btnGhost =
  "h-11 w-full rounded-xl border border-white/10 bg-white/[0.06] text-sm font-semibold text-white transition active:scale-[0.99] disabled:opacity-40";

export function GuestAccount({ blockSignOut }: { blockSignOut?: { blocked: boolean; reason: string } }) {
  const router = useRouter();
  const { isCz, locale } = useI18n();
  const { push } = useToast();
  const { me, loading, refresh, setAuthenticated } = useAuth();
  const { clearSession } = useSession();

  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  // The overview failed to load (offline, server down): shown with a retry instead of a skeleton forever.
  const [loadError, setLoadError] = useState<unknown>(null);
  // «Zkusit znovu»: bumping it loads the overview again.
  const [reloadKey, setReloadKey] = useState(0);
  const [sheet, setSheet] = useState<SheetMode | null>(null);
  const [openReceiptId, setOpenReceiptId] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  // Signed out here: the guest goes home, not to the sign-in page.
  const signedOutRef = useRef(false);

  // The e-mail is the account's login: shown, never changed here.
  const [profileForm, setProfileForm] = useState({ name: "", phone: "" });
  const [passwordForm, setPasswordForm] = useState({ current: "", next: "", repeat: "" });

  // Loaded once per account: a refreshed `me` of the same guest (after saving
  // the profile) doesn't reload it.
  const userId = me.authenticated ? me.user.id : null;
  useEffect(() => {
    if (loading) return;

    if (!userId) {
      if (!signedOutRef.current) router.replace("/auth?next=/cabinet");
      return;
    }

    let cancelled = false;
    api<AccountOverviewResponse>("/account/overview").then(
      (next) => {
        if (cancelled) return;
        setOverview(next);
        setLoadError(null);
      },
      (error: unknown) => {
        if (!cancelled) setLoadError(error);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [loading, userId, reloadKey, router]);

  useEffect(() => {
    if (!overview) return;
    setProfileForm({
      name: overview.user.name,
      phone: overview.user.phone,
    });
  }, [overview]);

  // Cashback is earned and spent PER VENUE, so the card shows the balance of
  // the venue the guest is in. Without one (account outside a table): the
  // venue the guest's cashback history is in, never a guessed one.
  const venue = useMemo(() => {
    const history = overview?.loyalty.history ?? [];
    const balanceOf = (slug: string | null) => {
      const here = history.filter((entry) => resolveVenueSlug(entry.venue.slug) === slug);
      return {
        availableCzk: here
          .filter((entry) => entry.status === "available")
          .reduce((sum, entry) => sum + entry.remainingCzk, 0),
        pendingCzk: here
          .filter((entry) => entry.status === "pending" || entry.status === "partial")
          .reduce((sum, entry) => sum + entry.remainingCzk, 0),
      };
    };

    const stored = getStoredVenueSlug();
    if (stored) return { name: getVenueName(stored), ...balanceOf(stored), others: [] as string[] };

    // Every venue the guest has cashback history in, the largest balance first.
    const slugs = Array.from(
      new Set(history.map((entry) => resolveVenueSlug(entry.venue.slug)).filter((slug): slug is NonNullable<typeof slug> => !!slug))
    );
    const venues = slugs
      .map((slug) => ({ slug, ...balanceOf(slug) }))
      .sort((a, b) => b.availableCzk + b.pendingCzk - (a.availableCzk + a.pendingCzk));
    const main = venues[0];
    if (!main) return { name: null, availableCzk: 0, pendingCzk: 0, others: [] as string[] };

    return {
      name: getVenueName(main.slug),
      availableCzk: main.availableCzk,
      pendingCzk: main.pendingCzk,
      // The other venues' cashback stays visible too (it is kept per venue).
      others: venues
        .slice(1)
        .filter((other) => other.availableCzk > 0)
        .map((other) => `${getVenueShortName(other.slug)} ${other.availableCzk} Kč`),
    };
  }, [overview]);

  // "" for an account without an address (Google / Apple with a hidden mail).
  const accountEmail = overview?.user.email ?? "";
  const canSaveProfile = !savingProfile && profileForm.name.trim().length > 0;

  const passwordsMatch = passwordForm.next.length > 0 && passwordForm.next === passwordForm.repeat;
  const canSavePassword =
    !savingPassword && passwordForm.current.length > 0 && passwordForm.next.trim().length >= 6 && passwordsMatch;

  const saveProfile = async () => {
    if (!canSaveProfile) return;
    setSavingProfile(true);
    try {
      const result = await api<{ ok: true; user: AccountOverviewResponse["user"] }>("/account/me", {
        method: "PATCH",
        // Name and phone only: the e-mail can't be edited here, and the server
        // keeps it as it is when none is sent.
        body: JSON.stringify(profileForm),
      });
      setOverview((current) => (current ? { ...current, user: result.user } : current));
      await refresh();
      setSheet(null);
      push({
        kind: "success",
        title: isCz ? "Uloženo" : "Saved",
        message: isCz ? "Profil byl aktualizován." : "Your profile was updated.",
      });
    } catch (error: unknown) {
      push({ kind: "error", title: isCz ? "Chyba" : "Error", message: guestErrorText(error, isCz) });
    } finally {
      setSavingProfile(false);
    }
  };

  const savePassword = async () => {
    if (!canSavePassword) return;
    setSavingPassword(true);
    try {
      await api("/account/change-password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: passwordForm.current, newPassword: passwordForm.next }),
      });
      setPasswordForm({ current: "", next: "", repeat: "" });
      setSheet(null);
      push({
        kind: "success",
        title: isCz ? "Heslo změněno" : "Password updated",
        message: isCz ? "Nové heslo je aktivní." : "Your new password is active.",
      });
    } catch (error: unknown) {
      push({
        kind: "error",
        title: isCz ? "Chyba" : "Error",
        message:
          errorCode(error) === "PASSWORD_INVALID"
            ? isCz
              ? "Aktuální heslo není správné."
              : "Current password is incorrect."
            : guestErrorText(error, isCz),
      });
    } finally {
      setSavingPassword(false);
    }
  };

  const signOut = async () => {
    if (signingOut) return;

    // Never detach the account mid-order or mid-payment: the guest would lose
    // the bill and its cashback.
    if (blockSignOut?.blocked) {
      push({ kind: "error", title: isCz ? "Zatím se nelze odhlásit" : "Can't sign out yet", message: blockSignOut.reason });
      return;
    }

    setSigningOut(true);
    try {
      // Detach this phone from the account first (needs the account cookie).
      await disableGuestPushOnLogout();
      const signedOut = await api("/auth/guest/logout", { method: "POST" }).then(
        () => true,
        () => false
      );
      clearSession();
      setVenueSlug(null);
      forgetLastEmail();
      signedOutRef.current = true;
      // Signed out for sure: say so at once. No answer: ask who is signed in.
      if (signedOut) setAuthenticated({ authenticated: false });
      else await refresh();
      router.replace("/");
    } finally {
      setSigningOut(false);
    }
  };

  if (!overview && loadError) {
    return (
      <div className="rounded-2xl border border-red-400/25 bg-red-500/10 p-3 text-xs text-red-200">
        <div>{guestErrorText(loadError, isCz)}</div>
        <button
          type="button"
          onClick={() => {
            setLoadError(null);
            setReloadKey((key) => key + 1);
          }}
          className="mt-2 font-semibold text-white underline underline-offset-4"
        >
          {isCz ? "Zkusit znovu" : "Try again"}
        </button>
      </div>
    );
  }

  if (loading || !overview) {
    return (
      <div className="animate-pulse space-y-2.5">
        <div className="h-40 rounded-3xl border border-white/10 bg-white/[0.04]" />
        <div className="h-36 rounded-2xl border border-white/10 bg-white/[0.04]" />
      </div>
    );
  }

  const percent = overview.loyalty.cashbackPercent;
  const receipts = overview.receipts;

  return (
    <div className="space-y-2.5">
      {/* The guest's card */}
      <div className="relative overflow-hidden rounded-3xl border border-gold/20 bg-[linear-gradient(145deg,#1b160d_0%,#120f0a_55%,#0c0a07_100%)] p-4 shadow-[0_14px_40px_rgba(0,0,0,0.45)]">
        <div className="pointer-events-none absolute -right-8 -top-10 h-28 w-28 rounded-full bg-gold/12 blur-3xl" />

        <div className="relative flex items-center justify-between gap-3">
          <div className="text-[10px] font-semibold tracking-[0.26em] text-gold/80">LOFT№8</div>
          {percent > 0 ? (
            <div className="rounded-full border border-gold/25 bg-gold/10 px-2 py-0.5 text-[10px] font-semibold text-gold">
              {percent}%
            </div>
          ) : null}
        </div>

        <div className="relative mt-3 text-[10px] uppercase tracking-[0.16em] text-white/35">
          {venue.name ? `Cashback · ${venue.name}` : "Cashback"}
        </div>

        <div className="relative mt-1 flex items-end gap-1.5">
          <div className="text-[32px] font-bold leading-none text-gold">{venue.availableCzk}</div>
          <div className="pb-0.5 text-sm font-medium text-gold/70">Kč</div>
          {venue.pendingCzk > 0 ? (
            <div className="ml-auto pb-1 text-[10px] text-amber-50/50">
              +{venue.pendingCzk} Kč · {isCz ? "po půlnoci" : "after midnight"}
            </div>
          ) : null}
        </div>

        {venue.others.length ? (
          <div className="relative mt-1.5 text-[10px] text-gold/60">{venue.others.join(" · ")}</div>
        ) : null}

        <div className="relative mt-3.5 flex items-center justify-between gap-3 border-t border-white/8 pt-3">
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold uppercase tracking-wide text-white">
              {overview.user.name}
            </div>
            <div className="mt-0.5 font-mono text-[10px] tracking-[0.16em] text-white/35">
              {formatCardNumber(overview.user.cardNumber)}
            </div>
          </div>
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-gold/25 bg-gold/10 text-xs font-semibold text-gold">
            {initials(overview.user.name)}
          </div>
        </div>

        <div className="relative mt-2.5 text-[10px] leading-4 text-white/25">
          {isCz ? "Apple Wallet a Google Wallet — již brzy" : "Apple Wallet and Google Wallet — coming soon"}
        </div>
      </div>

      {/* Actions */}
      <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/10 bg-white/[0.04]">
        <Row label={isCz ? "Profil" : "Profile"} onClick={() => setSheet("profile")} />
        <Row
          label={isCz ? "Moje účtenky" : "My receipts"}
          value={receipts.length ? String(receipts.length) : undefined}
          onClick={() => setSheet("receipts")}
        />
        <Row
          label={signingOut ? (isCz ? "Odhlašuji…" : "Signing out…") : isCz ? "Odhlásit se" : "Sign out"}
          onClick={() => void signOut()}
          disabled={signingOut || blockSignOut?.blocked}
          muted
        />
      </div>

      {blockSignOut?.blocked ? (
        <div className="px-1 text-center text-[11px] leading-5 text-white/35">{blockSignOut.reason}</div>
      ) : null}

      {/* Sheet: profile */}
      <Sheet
        open={sheet === "profile"}
        title={isCz ? "Profil" : "Profile"}
        onClose={() => setSheet(null)}
      >
        <div className="space-y-2">
          <Field
            label={isCz ? "Jméno" : "Name"}
            value={profileForm.name}
            autoComplete="name"
            onChange={(value) => setProfileForm((current) => ({ ...current, name: value }))}
          />
          <Field
            label={isCz ? "Telefon (nepovinné)" : "Phone (optional)"}
            value={profileForm.phone}
            autoComplete="tel"
            onChange={(value) => setProfileForm((current) => ({ ...current, phone: value }))}
          />
          {accountEmail ? <Field label="E-mail" value={accountEmail} type="email" readOnly /> : null}

          <button type="button" disabled={!canSaveProfile} onClick={() => void saveProfile()} className={btnPrimary}>
            {savingProfile ? (isCz ? "Ukládám…" : "Saving…") : isCz ? "Uložit" : "Save"}
          </button>

          <button
            type="button"
            onClick={() => setSheet("password")}
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-transparent px-3.5 py-3 text-left text-sm font-medium text-white/70 transition hover:text-white"
          >
            {isCz ? "Změnit heslo" : "Change password"}
            <span className="text-base leading-none text-white/25">›</span>
          </button>
        </div>
      </Sheet>

      {/* Sheet: password */}
      <Sheet
        open={sheet === "password"}
        title={isCz ? "Změnit heslo" : "Change password"}
        onClose={() => setSheet(null)}
      >
        <div className="space-y-2">
          <Field
            label={isCz ? "Aktuální heslo" : "Current password"}
            value={passwordForm.current}
            type="password"
            autoComplete="current-password"
            onChange={(value) => setPasswordForm((current) => ({ ...current, current: value }))}
          />
          <Field
            label={isCz ? "Nové heslo" : "New password"}
            value={passwordForm.next}
            type="password"
            autoComplete="new-password"
            onChange={(value) => setPasswordForm((current) => ({ ...current, next: value }))}
          />
          <Field
            label={isCz ? "Zopakujte heslo" : "Repeat password"}
            value={passwordForm.repeat}
            type="password"
            autoComplete="new-password"
            onChange={(value) => setPasswordForm((current) => ({ ...current, repeat: value }))}
          />

          {!passwordsMatch && passwordForm.repeat ? (
            <div className="rounded-xl border border-red-400/20 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
              {isCz ? "Hesla se neshodují." : "Passwords do not match."}
            </div>
          ) : null}

          <button type="button" disabled={!canSavePassword} onClick={() => void savePassword()} className={btnPrimary}>
            {savingPassword ? (isCz ? "Měním…" : "Updating…") : isCz ? "Změnit heslo" : "Change password"}
          </button>

          <button type="button" onClick={() => setSheet("profile")} className={btnGhost}>
            {isCz ? "Zpět" : "Back"}
          </button>
        </div>
      </Sheet>

      {/* Sheet: receipts */}
      <Sheet
        open={sheet === "receipts"}
        title={isCz ? "Moje účtenky" : "My receipts"}
        onClose={() => setSheet(null)}
      >
        {receipts.length === 0 ? (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-6 text-center text-xs text-white/45">
            {isCz ? "Zatím žádné účtenky." : "No receipts yet."}
          </div>
        ) : (
          <div className="space-y-1.5">
            {receipts.map((receipt) => {
              const open = openReceiptId === receipt.id;
              return (
                <div key={receipt.id} className="rounded-xl border border-white/10 bg-white/[0.03]">
                  <button
                    type="button"
                    onClick={() => setOpenReceiptId(open ? null : receipt.id)}
                    className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-white">
                        {new Date(receipt.closedAt).toLocaleDateString(locale, {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        })}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-white/40">
                        {receipt.venue.name} · {methodText(receipt.method, isCz)}
                      </div>
                    </div>
                    <div className="shrink-0 text-sm font-semibold text-white">{receipt.amountCzk} Kč</div>
                  </button>

                  {open ? (
                    <div className="space-y-1 border-t border-white/8 px-3.5 py-2.5">
                      {receipt.items.map((item) => (
                        <div key={item.key} className="flex justify-between gap-3 text-xs text-white/65">
                          <span className="min-w-0 truncate">
                            {(isCz && item.nameCs) || item.name} × {item.qty}
                          </span>
                          <span className="shrink-0">{item.totalCzk} Kč</span>
                        </div>
                      ))}
                      {receipt.tipCzk > 0 ? (
                        <div className="flex justify-between gap-3 text-xs text-white/65">
                          <span>{isCz ? "Spropitné" : "Tip"}</span>
                          <span className="shrink-0">+{receipt.tipCzk} Kč</span>
                        </div>
                      ) : null}
                      {receipt.cashbackEarnedCzk > 0 ? (
                        <div className="mt-1.5 border-t border-white/8 pt-1.5 text-xs text-gold">
                          {isCz ? "Získaný cashback" : "Cashback earned"}: +{receipt.cashbackEarnedCzk} Kč
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Sheet>
    </div>
  );
}
