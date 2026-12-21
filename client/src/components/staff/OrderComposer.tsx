"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { createTableOrder, isNoAnswer, newDraftId } from "@/lib/staffApi";
import { getStaffVenueSlug } from "@/lib/venue";
import { useStaffSession } from "@/providers/staffSession";
import { useToast } from "@/providers/toast";
import { useEscapeToClose, useScrollLock } from "@/lib/useModalA11y";
import { orderSectionsForRole } from "@/lib/staffRoles";
import { portionOf } from "@/lib/portion";
import { fitsSet, setPickKind } from "@/lib/setPicks";
import { buildSearchIndex, parseSearch, searchMenu } from "@/lib/menuSearch";
import { useVisibleViewport } from "@/lib/useVisibleViewport";
import type { MenuCategory, MenuItem, MenuResponse, MenuSection } from "@/types";

/**
 * Full-screen sheet for punching an order in at the table. Deliberately opened
 * IN PLACE (over the current tab) instead of navigating away, so the waiter
 * never loses the queue they came from and never has to find their way back.
 *
 * Built for speed: a section opens on all its categories at once, as tiles two
 * per row (no strip to scroll sideways); tap one for its dishes, «‹ Категории»
 * goes back. A small section (hookahs) shows its dishes right away, under their
 * category names. Dishes are compact tiles two per row, one tap on a tile adds
 * it (a «−» appears on it) and opens its comment field right in the tile (for a
 * hookah: flavour and strength). The order sits in one line at the bottom — tap
 * it for the list.
 *
 * An EXTRA (1 Kč, punched as many times as it costs) takes its quantity typed
 * in, right in the tile: «150» instead of 150 taps.
 *
 * Search finds a dish in every section by its English, Czech or Russian name
 * (lib/menuSearch). Enter adds the first hit and clears the field, the keyboard
 * stays up: «2 кол» ↵ «мохито» ↵. The bottom bar rides right above the keyboard,
 * so «Отправить заказ» is always one tap away.
 *
 * On save every line goes straight to its station: food → kitchen, drinks and
 * hookahs → bar. Two dishes or more for the kitchen: the waiter says how they
 * go out — «По готовности» (each when ready) or «Всё вместе».
 *
 * A sushi set (SUSHI SET …, SUSHI MENU …) asks which sushi go into it; they
 * ride under the set as «+» lines at 0 Kč, so the kitchen sees what to make.
 */

type DraftPick = { menuItemId: number; name: string; qty: number; comment: string };

// The server takes at most this many of one dish in one line.
const MAX_LINE_QTY = 999;

type DraftItem = {
  /** A dish: one line per dish ("d12"). A sushi set: every set its own line. */
  key: string;
  menuItemId: number;
  name: string;
  portion: string | null;
  priceCzk: number;
  qty: number;
  comment: string;
  /** A sushi set: the sushi picked for it. */
  picks?: DraftPick[];
};

/** Choosing the sushi of a set: a new set, or changing one already in the order. */
type Picking = {
  set: MenuItem;
  candidates: MenuItem[];
  editKey: string | null;
  /** New sets: how many go in with these sushi («2 сет» → two). */
  count: number;
  chosen: Record<number, number>;
  /** A comment to one sushi of the set («без огурца»). */
  pickComments: Record<number, string>;
  /** A comment to the whole set. */
  comment: string;
};

const dishKey = (menuItemId: number) => `d${menuItemId}`;

const newLine = (item: MenuItem, qty: number): DraftItem => ({
  key: dishKey(item.id),
  menuItemId: item.id,
  name: item.name,
  portion: portionOf(item.description),
  priceCzk: item.priceCzk,
  qty,
  comment: "",
});

/**
 * An EXTRA BAR / EXTRA KITCHEN: 1 Kč a piece, «20 punched = 20 Kč». Its
 * quantity is typed, and it counts as one position however many pieces
 * (the same rule as the «🍽 N» badge on the server).
 */
const typedQty = (dish: { priceCzk: number }) => dish.priceCzk <= 1;

// A section with at most this many dishes shows them right away (hookahs),
// a bigger one opens on its categories.
const DIRECT_MAX_ITEMS = 12;

const SECTION_LABEL: Record<MenuSection, string> = {
  DISHES: "Еда",
  DRINKS: "Напитки",
  HOOKAH: "Кальян",
};

function splitCatName(name: string) {
  const sep = " · ";
  if (!name.includes(sep)) return { group: name.trim(), sub: null as string | null };
  const [group, sub] = name.split(sep);
  return { group: (group ?? "").trim(), sub: (sub ?? "").trim() || null };
}

/** A category as a tile: its group small on top («SPIRITS»), its name below. */
function CategoryTile({ category, count, onOpen }: { category: MenuCategory; count: number; onOpen: () => void }) {
  const { group, sub } = splitCatName(category.name);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={[
        "relative flex h-14 flex-col justify-center rounded-lg border pl-2.5 pr-8 text-left transition active:bg-white/[0.08]",
        count > 0 ? "border-emerald-400/50 bg-emerald-500/[0.13]" : "border-white/10 bg-white/[0.045]",
      ].join(" ")}
    >
      {sub ? (
        <span className="truncate text-[8.5px] font-semibold uppercase leading-[11px] tracking-wide text-white/35">{group}</span>
      ) : null}
      <span className="line-clamp-2 text-[13px] font-bold leading-[15px] text-white">{sub ?? group}</span>
      {/* What of it is already in the order, else an arrow. */}
      {count > 0 ? (
        <span className="absolute right-2 top-1/2 min-w-[18px] -translate-y-1/2 rounded bg-emerald-300 px-1 text-center text-[11px] font-bold leading-4 tabular-nums text-black">
          {count}
        </span>
      ) : (
        <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[18px] leading-none text-white/25">›</span>
      )}
    </button>
  );
}

/**
 * The quantity, typed (an EXTRA): the number pad comes up on tap. On tap the
 * field starts empty with the current number pale behind it (iPhone does not
 * reliably select the old one, and «75» typed after «150» must not stay 150);
 * each digit counts at once. Left without a digit, the number stays as it was;
 * «0» takes the line off.
 */
function QtyField({ qty, name, onCommit, className }: { qty: number; name: string; onCommit: (qty: number) => void; className: string }) {
  // null: not being edited (shows the quantity); a string: what is typed now.
  const [text, setText] = useState<string | null>(null);
  // The quantity when the field was tapped: pale behind the typing, and what
  // it goes back to when the digits are erased again.
  const [before, setBefore] = useState(qty);
  const pale = text === null ? qty : before;
  return (
    <input
      aria-label={`Количество: ${name}`}
      className={className}
      inputMode="numeric"
      pattern="[0-9]*"
      autoComplete="off"
      enterKeyHint="done"
      placeholder={pale > 0 ? String(pale) : "кол-во"}
      value={text ?? (qty > 0 ? String(qty) : "")}
      onFocus={() => {
        setBefore(qty);
        setText("");
      }}
      onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, "").slice(0, String(MAX_LINE_QTY).length);
        setText(digits);
        const next = Math.min(MAX_LINE_QTY, Number(digits));
        if (next > 0) onCommit(next);
      }}
      onBlur={() => {
        if (text && Number(text) === 0) onCommit(0);
        else if (text === "" && qty !== before) onCommit(before);
        setText(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

function tapFeedback() {
  try {
    if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate(8);
  } catch {
    // vibration is a nicety only
  }
}

function ItemTile({
  item,
  qty,
  hint,
  next,
  priceCzk,
  comment,
  commentPlaceholder,
  onComment,
  onAdd,
  onMinus,
  onSetQty,
  full = false,
}: {
  item: MenuItem;
  qty: number;
  hint?: string | null;
  /** The first search hit: what Enter adds («↵ 2 шт.»). */
  next?: string | null;
  /** The price shown on the tile (a sushi picked for a set: 0 Kč). */
  priceCzk?: number;
  /** Once added, the comment field sits right in the tile — tap and type. */
  comment?: string;
  commentPlaceholder?: string;
  onComment?: (comment: string) => void;
  onAdd: () => void;
  onMinus: () => void;
  /** An EXTRA: the quantity is typed in a field that is always on the tile. */
  onSetQty?: (qty: number) => void;
  /** The line is at the most the server takes: «+» is off. */
  full?: boolean;
}) {
  const portion = portionOf(item.description);
  const minusButton = (
    <button
      type="button"
      aria-label={`Убрать: ${item.name}`}
      onClick={onMinus}
      className="grid h-6 w-7 place-items-center text-[15px] leading-none text-white active:bg-white/20"
    >
      −
    </button>
  );
  const plusButton = (
    <button
      type="button"
      aria-label={`Ещё: ${item.name}`}
      onClick={onAdd}
      disabled={full}
      className="grid h-6 w-7 place-items-center text-[15px] leading-none text-white active:bg-white/20 disabled:opacity-40"
    >
      +
    </button>
  );
  return (
    <div
      className={[
        "relative flex min-h-[50px] flex-col rounded-lg border px-2 py-1 transition",
        qty > 0 ? "border-emerald-400/50 bg-emerald-500/[0.13]" : "border-white/10 bg-white/[0.045]",
      ].join(" ")}
    >
      {/* The whole tile adds one more. */}
      <button
        type="button"
        aria-label={`Добавить: ${item.name}`}
        onClick={onAdd}
        className="absolute inset-0 rounded-lg active:bg-white/[0.07]"
      />
      {hint || next ? (
        <div className="pointer-events-none flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-[8.5px] font-semibold uppercase tracking-wide text-white/35">
            {hint}
          </span>
          {next ? (
            <span className="shrink-0 rounded bg-white px-1 text-[9px] font-bold leading-[13px] text-black">{next}</span>
          ) : null}
        </div>
      ) : null}
      <div className="pointer-events-none line-clamp-3 text-[11px] font-semibold leading-[13px] text-white">
        {item.name}
      </div>
      {/* Price, and once added the «− 2 +» counter. The row is the same height
          either way, so a tile never jumps under the finger. */}
      <div className="mt-auto flex h-6 items-center justify-between gap-1 pt-0.5">
        <div className="pointer-events-none min-w-0 truncate text-[10.5px] font-medium text-white/55">
          {priceCzk ?? item.priceCzk} Kč
          {portion ? <span className="text-white/35"> · {portion}</span> : null}
        </div>
        {onSetQty ? (
          // An EXTRA: the field is there from the start — a tap on it brings up
          // the number pad (a field that appears later would not, on iPhone).
          <div
            className={[
              "relative flex h-6 shrink-0 items-center overflow-hidden rounded-md border bg-black/55",
              qty > 0 ? "border-emerald-400/50" : "border-white/20",
            ].join(" ")}
          >
            {qty > 0 ? minusButton : null}
            <QtyField
              qty={qty}
              name={item.name}
              onCommit={onSetQty}
              className="h-6 w-12 bg-transparent text-center text-[12px] font-bold tabular-nums text-emerald-300 outline-none placeholder:font-medium placeholder:text-white/40"
            />
            {qty > 0 ? plusButton : null}
          </div>
        ) : qty > 0 ? (
          <div className="relative flex h-6 shrink-0 items-center overflow-hidden rounded-md border border-emerald-400/50 bg-black/55">
            {minusButton}
            <span className="min-w-[16px] text-center text-[12px] font-bold tabular-nums text-emerald-300">{qty}</span>
            {plusButton}
          </div>
        ) : null}
      </div>
      {qty > 0 && onComment ? (
        <input
          aria-label={`Комментарий: ${item.name}`}
          className="relative mt-1 h-7 w-full rounded-md border border-white/10 bg-black/45 px-2 text-[12px] text-amber-100 outline-none placeholder:text-white/30 focus:border-white/30"
          placeholder={commentPlaceholder ?? "Комментарий"}
          value={comment ?? ""}
          maxLength={300}
          enterKeyHint="done"
          onChange={(e) => onComment(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      ) : null}
    </div>
  );
}

function SmallQty({
  qty,
  name,
  onMinus,
  onPlus,
  onSetQty,
}: {
  qty: number;
  name: string;
  onMinus: () => void;
  onPlus: () => void;
  /** An EXTRA: the number can be typed. */
  onSetQty?: (qty: number) => void;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center rounded-lg border border-white/10 bg-black/30">
      <button type="button" aria-label="Убрать" onClick={onMinus} className="grid h-8 w-8 place-items-center text-base text-white active:bg-white/10">
        −
      </button>
      {onSetQty ? (
        <QtyField
          qty={qty}
          name={name}
          onCommit={onSetQty}
          className="h-8 w-12 bg-transparent text-center text-[13px] font-semibold tabular-nums text-white outline-none placeholder:text-white/40"
        />
      ) : (
        <span className="w-6 text-center text-[13px] font-semibold text-white">{qty}</span>
      )}
      <button
        type="button"
        aria-label="Добавить"
        onClick={onPlus}
        disabled={qty >= MAX_LINE_QTY}
        className="grid h-8 w-8 place-items-center text-base text-white active:bg-white/10 disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}

export function OrderComposer({
  open,
  tableId,
  tableCode,
  sessionId,
  onClose,
  onSaved,
}: {
  open: boolean;
  tableId: number;
  tableCode: string;
  /** The table's current session (read at the send, never kept from the opening). */
  sessionId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { staff } = useStaffSession();
  const { push } = useToast();
  const [listOpen, setListOpen] = useState(false);
  const [picking, setPicking] = useState<Picking | null>(null);
  useEscapeToClose(open && !listOpen && !picking, onClose);
  useEscapeToClose(open && listOpen && !picking, () => setListOpen(false));
  useEscapeToClose(open && !!picking, () => setPicking(null));
  useScrollLock(open);
  const setSeq = useRef(0);

  const [menu, setMenu] = useState<MenuResponse | null>(null);
  const [items, setItems] = useState<DraftItem[]>([]);
  const [section, setSection] = useState<MenuSection>("DISHES");
  const [catId, setCatId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  // The comment to the whole order: on top of the kitchen / bar card.
  const [orderComment, setOrderComment] = useState("");
  const [loading, setLoading] = useState(false);
  // The menu didn't load and nothing is cached: say so, with «Повторить».
  const [menuFailed, setMenuFailed] = useState(false);
  // Bumped by «Повторить»: loads the menu again.
  const [menuAttempt, setMenuAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // One per opening of the sheet: a resend of the same order after a lost
  // answer is recognised by the server and never becomes a second order.
  const draftId = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const visible = useVisibleViewport(open);
  const keyboard = visible?.keyboard ? visible : null;

  // Fresh draft every time the sheet opens.
  useEffect(() => {
    if (!open) return;
    draftId.current = newDraftId();
    setItems([]);
    setSearch("");
    setOrderComment("");
    setCatId(null);
    setListOpen(false);
    setPicking(null);
  }, [open, tableId]);

  useEffect(() => {
    if (!open) return;

    const venueSlug = staff?.venueSlug ?? getStaffVenueSlug();
    const cacheKey = `staffMenuCache:${venueSlug}`;

    // Paint instantly from cache (the menu rarely changes mid-shift), refresh after.
    let hadCache = false;
    try {
      const raw = sessionStorage.getItem(cacheKey);
      if (raw) {
        setMenu(JSON.parse(raw) as MenuResponse);
        hadCache = true;
      }
    } catch {
      // ignore cache read errors
    }

    let alive = true;
    const load = async () => {
      if (!hadCache) setLoading(true);
      setMenuFailed(false);
      try {
        // The staff menu: it also has what guests never see (a side punched
        // to a dish, a rental).
        const next = await api<MenuResponse>("/staff/dashboard/menu", { headers: { "X-Venue-Slug": venueSlug } });
        if (!alive) return;
        setMenu(next);
        try {
          sessionStorage.setItem(cacheKey, JSON.stringify(next));
        } catch {
          // ignore cache write errors
        }
      } catch {
        // Keep whatever is already on screen; with nothing, say so.
        if (alive && !hadCache) setMenuFailed(true);
      } finally {
        if (alive) setLoading(false);
      }
    };

    void load();
    return () => {
      alive = false;
    };
  }, [open, staff, menuAttempt]);

  // A hookah master may only add hookah; a waiter only food and drinks.
  const categories = useMemo<MenuCategory[]>(() => {
    const allowed = orderSectionsForRole(staff?.role);
    return (menu?.categories ?? []).filter((c) => (c.items?.length ?? 0) > 0 && allowed.includes(c.section));
  }, [menu, staff]);

  const sections = useMemo(
    () => (["DISHES", "DRINKS", "HOOKAH"] as MenuSection[]).filter((s) => categories.some((c) => c.section === s)),
    [categories]
  );

  useEffect(() => {
    if (sections.length && !sections.includes(section)) setSection(sections[0]);
  }, [sections, section]);

  const sectionCats = useMemo(() => categories.filter((c) => c.section === section), [categories, section]);
  // A small section (or one with a single category) shows its dishes right
  // away; a big one opens on its categories (catId null), one opens on a tap.
  const direct =
    sectionCats.length <= 1 || sectionCats.reduce((sum, c) => sum + c.items.length, 0) <= DIRECT_MAX_ITEMS;

  // The open category went away (menu refreshed, other section): back to the categories.
  useEffect(() => {
    if (catId !== null && !sectionCats.some((c) => c.id === catId)) setCatId(null);
  }, [sectionCats, catId]);

  const activeCat = direct ? null : (sectionCats.find((c) => c.id === catId) ?? null);

  const searchIndex = useMemo(
    () =>
      buildSearchIndex(
        categories.flatMap((c) => {
          const { group, sub } = splitCatName(c.name);
          return c.items.map((item) => ({
            item: { item, hint: sub ?? group },
            names: [item.name, item.nameCs, item.nameRu],
            extra: [c.name, item.description],
          }));
        })
      ),
    [categories]
  );
  const searching = search.trim().length > 0;
  const { qty: searchQty, text: searchText } = parseSearch(search);
  const searchResults = useMemo(() => (searchText ? searchMenu(searchIndex, searchText) : []), [searchIndex, searchText]);

  // Every new list starts at the top.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [section, catId, searchText]);

  // How many of each dish are in the order (several sets of one kind add up).
  const qtyById = useMemo(() => {
    const map = new Map<number, number>();
    for (const line of items) map.set(line.menuItemId, (map.get(line.menuItemId) ?? 0) + line.qty);
    return map;
  }, [items]);
  const lineByKey = useMemo(() => new Map(items.map((line) => [line.key, line])), [items]);
  // Positions: an EXTRA is one, however many pieces.
  const totalQty = items.reduce((sum, i) => sum + (typedQty(i) ? 1 : i.qty), 0);
  // The green number on a category tile: what of it is in the order.
  const countInCategory = (category: MenuCategory) =>
    category.items.reduce((sum, item) => {
      const qty = qtyById.get(item.id) ?? 0;
      return sum + (typedQty(item) ? Math.min(qty, 1) : qty);
    }, 0);
  // The category every dish sits in: a set's sushi come from its own category.
  const categoryOfItem = useMemo(() => {
    const map = new Map<number, MenuCategory>();
    for (const category of menu?.categories ?? []) for (const item of category.items) map.set(item.id, category);
    return map;
  }, [menu]);
  const setCandidates = (set: MenuItem) => {
    const kind = setPickKind(set);
    if (!kind) return [];
    return (categoryOfItem.get(set.id)?.items ?? []).filter((item) => item.id !== set.id && fitsSet(kind, item));
  };
  // Which station makes each dish (a dessert may go to the bar).
  const stationById = useMemo(() => {
    const map = new Map<number, MenuSection>();
    for (const category of menu?.categories ?? []) {
      for (const item of category.items) map.set(item.id, item.station ?? category.section);
    }
    return map;
  }, [menu]);
  const sectionById = useMemo(() => {
    const map = new Map<number, MenuSection>();
    for (const category of menu?.categories ?? []) {
      for (const item of category.items) map.set(item.id, category.section);
    }
    return map;
  }, [menu]);
  const kitchenLines = items.filter((i) => stationById.get(i.menuItemId) === "DISHES").length;
  // Two dishes or more for the kitchen: how they go out.
  const askServeMode = kitchenLines >= 2;
  const totalCzk = items.reduce((sum, i) => sum + i.priceCzk * i.qty, 0);

  // Every change of the draft goes through here: while it is being sent the
  // draft is frozen, so nothing added at that moment is silently left out.
  const change = (update: (current: DraftItem[]) => DraftItem[]) => {
    if (!savingRef.current) setItems(update);
  };

  useEffect(() => {
    if (listOpen && items.length === 0) setListOpen(false);
  }, [listOpen, items.length]);

  /** True when it opened the sushi window instead of adding. */
  const add = (item: MenuItem, count = 1) => {
    if (savingRef.current) return false;
    tapFeedback();
    // A sushi set first asks which sushi go into it.
    const candidates = setCandidates(item);
    if (candidates.length) {
      setPicking({ set: item, candidates, editKey: null, count, chosen: {}, pickComments: {}, comment: "" });
      return true;
    }
    const key = dishKey(item.id);
    change((current) => {
      const index = current.findIndex((entry) => entry.key === key);
      if (index >= 0) {
        const next = [...current];
        next[index] = { ...next[index], qty: Math.min(MAX_LINE_QTY, next[index].qty + count) };
        return next;
      }
      return [...current, newLine(item, Math.min(MAX_LINE_QTY, count))];
    });
    return false;
  };

  /** An EXTRA: the quantity typed on its tile (0 takes it off). */
  const setTypedQty = (item: MenuItem, qty: number) => {
    const key = dishKey(item.id);
    change((current) => {
      if (qty <= 0) return current.filter((entry) => entry.key !== key);
      const index = current.findIndex((entry) => entry.key === key);
      if (index < 0) return [...current, newLine(item, qty)];
      const next = [...current];
      next[index] = { ...next[index], qty };
      return next;
    });
  };

  /** The quantity typed in the order list (0 takes the line off). */
  const setLineQty = (key: string, qty: number) =>
    change((current) =>
      qty <= 0 ? current.filter((i) => i.key !== key) : current.map((i) => (i.key === key ? { ...i, qty } : i))
    );

  /** Enter in the search: the first hit (× the number typed before it), then a clean field. */
  const addFirstHit = (input: HTMLInputElement) => {
    const first = searchResults[0];
    if (!first) return;
    // The sushi window needs the screen: the keyboard goes down.
    if (add(first.item, searchQty)) input.blur();
    setSearch("");
  };

  const setLineComment = (key: string, comment: string) =>
    change((current) => current.map((i) => (i.key === key ? { ...i, comment } : i)));

  const removeLine = (key: string) => change((current) => current.filter((i) => i.key !== key));

  const minusLine = (key: string) =>
    change((current) => current.map((i) => (i.key === key ? { ...i, qty: i.qty - 1 } : i)).filter((i) => i.qty > 0));

  const plusLine = (key: string) =>
    change((current) => current.map((i) => (i.key === key ? { ...i, qty: Math.min(MAX_LINE_QTY, i.qty + 1) } : i)));

  /** «−» on a tile: one dish less; for a sushi set — the last set of that kind. */
  const minusTile = (item: MenuItem) => {
    const lines = items.filter((line) => line.menuItemId === item.id);
    const last = lines[lines.length - 1];
    if (!last) return;
    if (last.picks) removeLine(last.key);
    else minusLine(last.key);
  };

  const editPicks = (line: DraftItem) => {
    const set = menu?.categories.flatMap((category) => category.items).find((item) => item.id === line.menuItemId);
    const candidates = set ? setCandidates(set) : [];
    if (!set || !line.picks || candidates.length === 0) return;
    setPicking({
      set,
      candidates,
      editKey: line.key,
      count: 1,
      chosen: Object.fromEntries(line.picks.map((pick) => [pick.menuItemId, pick.qty])),
      pickComments: Object.fromEntries(line.picks.map((pick) => [pick.menuItemId, pick.comment])),
      comment: line.comment,
    });
  };

  const setPickComment = (menuItemId: number, comment: string) =>
    setPicking((current) =>
      current ? { ...current, pickComments: { ...current.pickComments, [menuItemId]: comment } } : current
    );

  const changePick = (menuItemId: number, delta: 1 | -1) => {
    if (delta > 0) tapFeedback();
    setPicking((current) => {
      if (!current) return current;
      const qty = Math.max(0, Math.min(50, (current.chosen[menuItemId] ?? 0) + delta));
      return { ...current, chosen: { ...current.chosen, [menuItemId]: qty } };
    });
  };

  const pickedCount = picking ? Object.values(picking.chosen).reduce((sum, qty) => sum + qty, 0) : 0;

  const confirmPicks = () => {
    if (!picking) return;
    const picks = picking.candidates
      .filter((candidate) => (picking.chosen[candidate.id] ?? 0) > 0)
      .map((candidate) => ({
        menuItemId: candidate.id,
        name: candidate.name,
        qty: picking.chosen[candidate.id],
        comment: picking.pickComments[candidate.id] ?? "",
      }));
    // Without a single sushi the kitchen wouldn't know what to make.
    if (picks.length === 0) return;
    const { set, editKey, count, comment } = picking;
    // Each set is its own line (its own sushi); «2 сет» adds two alike.
    const newSets = Array.from({ length: editKey ? 0 : count }, () => ({
      key: `s${set.id}-${++setSeq.current}`,
      menuItemId: set.id,
      name: set.name,
      portion: portionOf(set.description),
      priceCzk: set.priceCzk,
      qty: 1,
      comment,
      picks,
    }));
    change((current) =>
      editKey ? current.map((line) => (line.key === editKey ? { ...line, picks, comment } : line)) : [...current, ...newSets]
    );
    setPicking(null);
  };

  const chooseSection = (next: MenuSection) => {
    setSection(next);
    setCatId(null);
  };

  const save = async (serveMode?: "readiness" | "together") => {
    // A ref, not the state: two taps that land before the re-render would both
    // still see saving=false and send the order twice.
    if (!items.length || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);

    const result = await createTableOrder(draftId.current, {
      tableId,
      sessionId,
      ...(serveMode ? { serveMode } : {}),
      ...(orderComment.trim() ? { comment: orderComment.trim() } : {}),
      items: items.map((i) => ({
        menuItemId: i.menuItemId,
        qty: i.qty,
        comment: i.comment.trim() || undefined,
        ...(i.picks?.length
          ? {
              picks: i.picks.map((pick) => ({
                menuItemId: pick.menuItemId,
                qty: pick.qty,
                ...(pick.comment.trim() ? { comment: pick.comment.trim() } : {}),
              })),
            }
          : {}),
      })),
    }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });

    if (!result.ok) {
      push(
        isNoAnswer(result)
          ? { kind: "error", title: "Нет ответа от сервера", message: "Заказ мог уйти. Нажмите «Отправить заказ» ещё раз — дважды он не придёт." }
          : { kind: "error", title: "Не сохранилось", message: result.error }
      );
      return;
    }

    setListOpen(false);
    push({
      kind: "success",
      title: "Заказ отправлен",
      message: `Стол ${tableCode} · ${totalCzk} Kč${
        serveMode === "readiness" ? " · по готовности" : serveMode === "together" ? " · всё вместе" : ""
      }`,
    });
    onSaved();
  };

  if (!open) return null;

  const tile = (item: MenuItem, hint?: string | null, next?: string | null) => {
    // A sushi set takes its comment in the sushi window (several sets — several lines).
    const isSet = !!setPickKind(item) && setCandidates(item).length > 0;
    const key = dishKey(item.id);
    return (
      <ItemTile
        key={item.id}
        item={item}
        hint={hint}
        next={next}
        qty={qtyById.get(item.id) ?? 0}
        comment={isSet ? undefined : lineByKey.get(key)?.comment}
        commentPlaceholder={sectionById.get(item.id) === "HOOKAH" ? "Вкус, крепость" : "Комментарий"}
        onComment={isSet ? undefined : (text) => setLineComment(key, text)}
        onAdd={() => add(item)}
        onMinus={() => minusTile(item)}
        onSetQty={!isSet && typedQty(item) ? (qty) => setTypedQty(item, qty) : undefined}
        full={(lineByKey.get(key)?.qty ?? 0) >= MAX_LINE_QTY}
      />
    );
  };
  const catName = (category: MenuCategory) => {
    const { group, sub } = splitCatName(category.name);
    return sub ? (
      <>
        <span className="text-white/40">{group} · </span>
        {sub}
      </>
    ) : (
      group
    );
  };

  // The comment to the whole order — right above «Отправить», once something is added.
  const orderCommentField = items.length ? (
    <input
      aria-label="Комментарий ко всему заказу"
      className="mb-2 h-9 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-[12.5px] text-amber-100 outline-none placeholder:text-white/35 focus:border-white/25"
      placeholder="Комментарий ко всему заказу"
      value={orderComment}
      maxLength={500}
      enterKeyHint="done"
      readOnly={saving}
      onChange={(e) => setOrderComment(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  ) : null;

  const sendButtons = askServeMode ? (
    <>
      <div className="mb-1 text-[11px] font-semibold text-white/50">Кухня отдаёт:</div>
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          disabled={saving}
          onClick={() => void save("readiness")}
          className="h-12 rounded-xl bg-white text-[15px] font-semibold text-black transition active:scale-[0.99] disabled:opacity-40"
        >
          {saving ? "…" : "По готовности"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => void save("together")}
          className="h-12 rounded-xl bg-white text-[15px] font-semibold text-black transition active:scale-[0.99] disabled:opacity-40"
        >
          {saving ? "…" : "Всё вместе"}
        </button>
      </div>
    </>
  ) : (
    <button
      type="button"
      disabled={!items.length || saving}
      onClick={() => void save()}
      className="h-12 w-full rounded-xl bg-white text-[15px] font-semibold text-black transition active:scale-[0.99] disabled:opacity-40"
    >
      {saving ? "Отправляем…" : "Отправить заказ"}
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-[90] flex flex-col bg-[#07070a]"
      // With the keyboard up the sheet is only as tall as what stays visible.
      style={keyboard ? { top: keyboard.top, height: keyboard.height, bottom: "auto" } : undefined}
      role="dialog"
      aria-modal="true"
    >
      {/* Header: table, search, sections */}
      <div className="staff-safe-top border-b border-white/10 bg-[#0c0c11] px-3 pb-2">
        <div className="mx-auto flex max-w-md items-center justify-between gap-3">
          <div className="truncate text-[15px] font-semibold text-white">
            <span className="text-white/45">Заказ · </span>Стол {tableCode}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-8 shrink-0 rounded-lg border border-white/10 bg-white/5 px-3 text-[12px] font-semibold text-white/80"
          >
            Закрыть
          </button>
        </div>

        <div className="mx-auto mt-2 max-w-md space-y-1.5">
          <div className="relative">
            <input
              className="h-9 w-full rounded-xl border border-white/10 bg-black/40 pl-3 pr-9 text-[13px] text-white outline-none placeholder:text-white/35 focus:border-white/25"
              placeholder="Поиск: «2 кол», «батат», «mojito»"
              value={search}
              enterKeyHint="enter"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                addFirstHit(e.currentTarget);
              }}
            />
            {search ? (
              <button
                type="button"
                aria-label="Очистить поиск"
                onClick={() => setSearch("")}
                className="absolute right-1 top-1 grid h-7 w-7 place-items-center rounded-lg text-base text-white/60 active:bg-white/10"
              >
                ×
              </button>
            ) : null}
          </div>

          {!searching && sections.length > 1 ? (
            <div className="flex gap-1 rounded-xl border border-white/10 bg-black/30 p-0.5">
              {sections.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => chooseSection(s)}
                  className={[
                    "h-8 flex-1 rounded-lg text-[12px] font-semibold transition",
                    s === section ? "bg-white text-black" : "text-white/65",
                  ].join(" ")}
                >
                  {SECTION_LABEL[s]}
                </button>
              ))}
            </div>
          ) : null}

          {!searching && activeCat ? (
            // Inside a category: back to all of them in one tap.
            <div className="flex h-8 items-center gap-2">
              <button
                type="button"
                onClick={() => setCatId(null)}
                className="h-8 shrink-0 rounded-lg border border-white/10 bg-white/5 pl-2 pr-3 text-[12px] font-semibold text-white/85 active:bg-white/10"
              >
                ‹ Категории
              </button>
              <div className="min-w-0 truncate text-[13px] font-semibold text-white">{catName(activeCat)}</div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Tiles */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto overscroll-contain px-3 py-2.5">
        <div className="mx-auto max-w-md">
          {loading && !menu ? <div className="text-[13px] text-white/55">Загружаем меню…</div> : null}
          {menuFailed && !menu ? (
            <button
              type="button"
              onClick={() => setMenuAttempt((attempt) => attempt + 1)}
              className="text-left text-[13px] text-red-200/80"
            >
              Меню не загрузилось. Повторить
            </button>
          ) : null}

          {searching ? (
            // Search: matching dishes from every section, the best first — Enter adds it.
            <div className="grid grid-cols-2 gap-1">
              {searchResults.map(({ item, hint }, index) =>
                tile(item, hint, index === 0 ? (searchQty > 1 ? `↵ ${searchQty} шт.` : "↵ добавить") : null)
              )}
            </div>
          ) : activeCat ? (
            // The dishes of the category, two per row.
            <div className="grid grid-cols-2 gap-1">{activeCat.items.map((i) => tile(i))}</div>
          ) : direct ? (
            // A small section: every dish right away, under its category's name.
            <div className="space-y-2">
              {sectionCats.map((c) => (
                <div key={c.id}>
                  <div className="mb-1 truncate px-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-white/40">
                    {c.name}
                  </div>
                  <div className="grid grid-cols-2 gap-1">{c.items.map((i) => tile(i))}</div>
                </div>
              ))}
            </div>
          ) : (
            // All the categories of the section at once, two per row.
            <div className="grid grid-cols-2 gap-1.5">
              {sectionCats.map((c) => (
                <CategoryTile key={c.id} category={c} count={countInCategory(c)} onOpen={() => setCatId(c.id)} />
              ))}
            </div>
          )}

          {!loading && searching && searchResults.length === 0 ? (
            <div className="rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[13px] text-white/60">
              {searchText ? "Ничего не найдено." : `${searchQty} шт. — наберите блюдо`}
            </div>
          ) : null}
        </div>
      </div>

      {/* The order in one line + send (right above the keyboard, if it is up) */}
      <div className={["border-t border-white/10 bg-[#0c0c11] px-3 pt-2", keyboard ? "pb-2" : "staff-safe-bottom"].join(" ")}>
        <div className="mx-auto max-w-md">
          <button
            type="button"
            disabled={!items.length}
            onClick={() => setListOpen(true)}
            className="mb-2 flex w-full items-center justify-between gap-3 rounded-lg py-0.5 text-left"
          >
            <span className="text-[12.5px] text-white/55">
              {totalQty > 0 ? (
                <>
                  Заказ · <span className="font-semibold text-white">{totalQty} поз.</span>
                  <span className="text-white/40"> · список и комментарии ▴</span>
                </>
              ) : (
                "Нажмите на позицию — она добавится"
              )}
            </span>
            <span className="shrink-0 text-[16px] font-bold text-white">{totalCzk} Kč</span>
          </button>
          {/* While searching the dishes get the room. */}
          {searching ? null : orderCommentField}
          {sendButtons}
        </div>
      </div>

      {/* The order: quantities and comments */}
      {listOpen ? (
        <div className="fixed inset-0 z-[95] flex items-end justify-center" role="dialog" aria-modal="true">
          <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={() => setListOpen(false)} />
          <div className="relative flex max-h-[80dvh] w-full max-w-md flex-col rounded-t-2xl border border-white/10 bg-[#0c0c11] staff-sheet-bottom">
            <div className="flex items-center justify-between gap-3 px-3 pb-2 pt-3">
              <div className="text-[15px] font-semibold text-white">
                Заказ · Стол {tableCode} <span className="text-white/45">· {totalCzk} Kč</span>
              </div>
              <button
                type="button"
                onClick={() => setListOpen(false)}
                className="h-8 shrink-0 rounded-lg border border-white/10 bg-white/5 px-3 text-[12px] font-semibold text-white/80"
              >
                Готово
              </button>
            </div>
            <div className="flex-1 space-y-1.5 overflow-y-auto overscroll-contain px-3 pb-2">
              {items.map((line) => (
                <div key={line.key} className="rounded-xl border border-white/10 bg-white/[0.04] p-2">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-2 text-[12.5px] font-semibold leading-[15px] text-white">
                        {line.name}
                        {line.portion ? <span className="font-medium text-white/45"> · {line.portion}</span> : null}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-white/50">
                        {line.picks ? `${line.priceCzk} Kč` : `${line.priceCzk} Kč × ${line.qty} = ${line.priceCzk * line.qty} Kč`}
                      </div>
                    </div>
                    {line.picks ? (
                      // A sushi set: change its sushi, or take the set off.
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => editPicks(line)}
                          className="h-8 rounded-lg border border-white/10 bg-black/30 px-2.5 text-[12px] font-semibold text-white/85 active:bg-white/10"
                        >
                          Изменить
                        </button>
                        <button
                          type="button"
                          aria-label={`Убрать: ${line.name}`}
                          onClick={() => removeLine(line.key)}
                          className="grid h-8 w-8 place-items-center rounded-lg border border-white/10 bg-black/30 text-base text-white active:bg-white/10"
                        >
                          −
                        </button>
                      </div>
                    ) : (
                      <SmallQty
                        qty={line.qty}
                        name={line.name}
                        onMinus={() => minusLine(line.key)}
                        onPlus={() => plusLine(line.key)}
                        onSetQty={typedQty(line) ? (qty) => setLineQty(line.key, qty) : undefined}
                      />
                    )}
                  </div>
                  {line.picks ? (
                    <div className="mt-1 space-y-0.5">
                      {line.picks.map((pick) => (
                        <div key={pick.menuItemId} className="text-[12px] font-medium leading-[15px] text-emerald-200/90">
                          + {pick.qty} × {pick.name}
                          {pick.comment.trim() ? (
                            <div className="pl-3 text-[11.5px] font-medium text-amber-200">{pick.comment.trim()}</div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <input
                    className="mt-1.5 h-8 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-[12.5px] text-white outline-none placeholder:text-white/30 focus:border-white/25"
                    placeholder={
                      sectionById.get(line.menuItemId) === "HOOKAH"
                        ? "Вкус, крепость (необязательно)"
                        : "Комментарий (необязательно)"
                    }
                    value={line.comment}
                    maxLength={300}
                    onChange={(e) => setLineComment(line.key, e.target.value)}
                  />
                </div>
              ))}
            </div>
            <div className="border-t border-white/10 px-3 pt-2">
              {orderCommentField}
              {sendButtons}
            </div>
          </div>
        </div>
      ) : null}

      {/* A sushi set: which sushi go into it (0 Kč each). */}
      {picking ? (
        <div className="fixed inset-0 z-[96] flex items-end justify-center" role="dialog" aria-modal="true">
          <button type="button" aria-label="Закрыть" className="absolute inset-0 bg-black/60" onClick={() => setPicking(null)} />
          <div className="relative flex max-h-[85dvh] w-full max-w-md flex-col rounded-t-2xl border border-white/10 bg-[#0c0c11] staff-sheet-bottom">
            <div className="flex items-center justify-between gap-3 px-3 pb-2 pt-3">
              <div className="min-w-0">
                <div className="truncate text-[15px] font-semibold text-white">{picking.set.name}</div>
                <div className="text-[11.5px] text-white/50">
                  Выберите суши · {picking.set.priceCzk} Kč за сет{picking.count > 1 ? ` · сетов: ${picking.count}` : ""}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPicking(null)}
                className="h-8 shrink-0 rounded-lg border border-white/10 bg-white/5 px-3 text-[12px] font-semibold text-white/80"
              >
                Отмена
              </button>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain px-3 pb-2">
              <div className="grid grid-cols-2 gap-1">
                {picking.candidates.map((candidate) => (
                  <ItemTile
                    key={candidate.id}
                    item={candidate}
                    priceCzk={0}
                    qty={picking.chosen[candidate.id] ?? 0}
                    comment={picking.pickComments[candidate.id] ?? ""}
                    onComment={(text) => setPickComment(candidate.id, text)}
                    onAdd={() => changePick(candidate.id, 1)}
                    onMinus={() => changePick(candidate.id, -1)}
                  />
                ))}
              </div>
            </div>
            <div className="border-t border-white/10 px-3 pt-2">
              <input
                aria-label={`Комментарий: ${picking.set.name}`}
                className="mb-2 h-9 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-[12.5px] text-amber-100 outline-none placeholder:text-white/30 focus:border-white/25"
                placeholder="Комментарий"
                value={picking.comment}
                maxLength={300}
                enterKeyHint="done"
                onChange={(e) => {
                  const comment = e.target.value;
                  setPicking((current) => (current ? { ...current, comment } : current));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
              />
              <button
                type="button"
                disabled={pickedCount === 0}
                onClick={confirmPicks}
                className="h-12 w-full rounded-xl bg-white text-[15px] font-semibold text-black transition active:scale-[0.99] disabled:opacity-40"
              >
                {pickedCount === 0
                  ? "Выберите суши"
                  : picking.editKey
                    ? `Сохранить · ${pickedCount} шт.`
                    : `Добавить${picking.count > 1 ? ` ×${picking.count}` : ""} · ${pickedCount} шт.`}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
