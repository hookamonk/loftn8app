"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { createTableOrder } from "@/lib/staffApi";
import { getStaffVenueSlug } from "@/lib/venue";
import { useStaffSession } from "@/providers/staffSession";
import { useToast } from "@/providers/toast";
import { useEscapeToClose } from "@/lib/useModalA11y";
import { orderSectionsForRole } from "@/lib/staffRoles";
import { portionOf } from "@/lib/portion";
import { fitsSet, setPickKind } from "@/lib/setPicks";
import type { MenuCategory, MenuItem, MenuResponse, MenuSection } from "@/types";

/**
 * Full-screen sheet for punching an order in at the table. Deliberately opened
 * IN PLACE (over the current tab) instead of navigating away, so the waiter
 * never loses the queue they came from and never has to find their way back.
 *
 * Built for speed: the first category is open right away, the others are one
 * tap away in the row above; dishes are compact tiles two per row, one tap on
 * a tile adds it (a «−» appears on it) and opens its comment field right in the
 * tile (for a hookah: flavour and strength). Search shows tiles from every
 * section. The order sits in one line at the bottom — tap it for the list.
 *
 * On save every line goes straight to its station: food → kitchen, drinks and
 * hookahs → bar. Two dishes or more for the kitchen: the waiter says how they
 * go out — «По готовности» (each when ready) or «Всё вместе».
 *
 * A sushi set (SUSHI SET …, SUSHI MENU …) asks which sushi go into it; they
 * ride under the set as «+» lines at 0 Kč, so the kitchen sees what to make.
 */

type DraftPick = { menuItemId: number; name: string; qty: number; comment: string };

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
  chosen: Record<number, number>;
  /** A comment to one sushi of the set («без огурца»). */
  pickComments: Record<number, string>;
  /** A comment to the whole set. */
  comment: string;
};

const dishKey = (menuItemId: number) => `d${menuItemId}`;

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

function Pill({
  active,
  children,
  onClick,
}: {
  active?: boolean;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "whitespace-nowrap rounded-full border px-3 py-2 text-xs font-semibold transition",
        active
          ? "border-white/10 bg-white text-black"
          : "border-white/10 bg-white/5 text-white/80 hover:bg-white/10",
      ].join(" ")}
    >
      {children}
    </button>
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
  priceCzk,
  comment,
  commentPlaceholder,
  onComment,
  onAdd,
  onMinus,
}: {
  item: MenuItem;
  qty: number;
  hint?: string | null;
  /** The price shown on the tile (a sushi picked for a set: 0 Kč). */
  priceCzk?: number;
  /** Once added, the comment field sits right in the tile — tap and type. */
  comment?: string;
  commentPlaceholder?: string;
  onComment?: (comment: string) => void;
  onAdd: () => void;
  onMinus: () => void;
}) {
  const portion = portionOf(item.description);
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
      {hint ? (
        <div className="pointer-events-none truncate text-[8.5px] font-semibold uppercase tracking-wide text-white/35">
          {hint}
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
        {qty > 0 ? (
          <div className="relative flex h-6 shrink-0 items-center overflow-hidden rounded-md border border-emerald-400/50 bg-black/55">
            <button
              type="button"
              aria-label={`Убрать: ${item.name}`}
              onClick={onMinus}
              className="grid h-6 w-7 place-items-center text-[15px] leading-none text-white active:bg-white/20"
            >
              −
            </button>
            <span className="min-w-[16px] text-center text-[12px] font-bold tabular-nums text-emerald-300">{qty}</span>
            <button
              type="button"
              aria-label={`Ещё: ${item.name}`}
              onClick={onAdd}
              className="grid h-6 w-7 place-items-center text-[15px] leading-none text-white active:bg-white/20"
            >
              +
            </button>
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

function SmallQty({ qty, onMinus, onPlus }: { qty: number; onMinus: () => void; onPlus: () => void }) {
  return (
    <div className="flex h-8 shrink-0 items-center rounded-lg border border-white/10 bg-black/30">
      <button type="button" aria-label="Убрать" onClick={onMinus} className="grid h-8 w-8 place-items-center text-base text-white active:bg-white/10">
        −
      </button>
      <span className="w-6 text-center text-[13px] font-semibold text-white">{qty}</span>
      <button type="button" aria-label="Добавить" onClick={onPlus} className="grid h-8 w-8 place-items-center text-base text-white active:bg-white/10">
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
  requestId,
  onClose,
  onSaved,
}: {
  open: boolean;
  tableId: number;
  tableCode: string;
  sessionId: string;
  requestId?: string;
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
  const setSeq = useRef(0);

  const [menu, setMenu] = useState<MenuResponse | null>(null);
  const [items, setItems] = useState<DraftItem[]>([]);
  const [section, setSection] = useState<MenuSection>("DISHES");
  const [catId, setCatId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  // The comment to the whole order: on top of the kitchen / bar card.
  const [orderComment, setOrderComment] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Fresh draft every time the sheet opens.
  useEffect(() => {
    if (!open) return;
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

    const load = async () => {
      if (!hadCache) setLoading(true);
      try {
        // The staff menu also has what guests never see (a side punched to a
        // dish, a rental). A server that doesn't have it yet → the guest menu.
        const headers = { "X-Venue-Slug": venueSlug };
        const next = await api<MenuResponse>("/staff/dashboard/menu", { headers }).catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404) return api<MenuResponse>("/menu", { headers });
          throw e;
        });
        setMenu(next);
        try {
          sessionStorage.setItem(cacheKey, JSON.stringify(next));
        } catch {
          // ignore cache write errors
        }
      } catch {
        // keep whatever we already have on screen
      } finally {
        setLoading(false);
      }
    };

    void load();
  }, [open, staff]);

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

  // The first category of the section is open right away.
  useEffect(() => {
    if (!sectionCats.length) {
      setCatId(null);
      return;
    }
    if (catId && sectionCats.some((c) => c.id === catId)) return;
    setCatId(sectionCats[0].id);
  }, [sectionCats, catId]);

  const activeCat = sectionCats.find((c) => c.id === catId) ?? sectionCats[0] ?? null;
  const query = search.trim().toLowerCase();

  const searchResults = useMemo(() => {
    if (!query) return [];
    return categories.flatMap((c) =>
      c.items
        .filter((i) =>
          // Czech names too: «česnek», «vejce» find what the kitchen calls them.
          `${i.name} ${i.nameCs ?? ""} ${i.description ?? ""} ${c.name}`.toLowerCase().includes(query)
        )
        .map((i) => ({ item: i, hint: splitCatName(c.name).sub ?? splitCatName(c.name).group }))
    );
  }, [categories, query]);

  // Every new list starts at the top.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [section, catId, query]);

  // How many of each dish are in the order (several sets of one kind add up).
  const qtyById = useMemo(() => {
    const map = new Map<number, number>();
    for (const line of items) map.set(line.menuItemId, (map.get(line.menuItemId) ?? 0) + line.qty);
    return map;
  }, [items]);
  const lineByKey = useMemo(() => new Map(items.map((line) => [line.key, line])), [items]);
  const totalQty = items.reduce((sum, i) => sum + i.qty, 0);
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

  useEffect(() => {
    if (listOpen && items.length === 0) setListOpen(false);
  }, [listOpen, items.length]);

  const add = (item: MenuItem) => {
    tapFeedback();
    // A sushi set first asks which sushi go into it.
    const candidates = setCandidates(item);
    if (candidates.length) {
      setPicking({ set: item, candidates, editKey: null, chosen: {}, pickComments: {}, comment: "" });
      return;
    }
    const key = dishKey(item.id);
    setItems((current) => {
      const index = current.findIndex((entry) => entry.key === key);
      if (index >= 0) {
        const next = [...current];
        next[index] = { ...next[index], qty: next[index].qty + 1 };
        return next;
      }
      return [
        ...current,
        {
          key,
          menuItemId: item.id,
          name: item.name,
          portion: portionOf(item.description),
          priceCzk: item.priceCzk,
          qty: 1,
          comment: "",
        },
      ];
    });
  };

  const setLineComment = (key: string, comment: string) =>
    setItems((current) => current.map((i) => (i.key === key ? { ...i, comment } : i)));

  const removeLine = (key: string) => setItems((current) => current.filter((i) => i.key !== key));

  const minusLine = (key: string) =>
    setItems((current) =>
      current.map((i) => (i.key === key ? { ...i, qty: i.qty - 1 } : i)).filter((i) => i.qty > 0)
    );

  const plusLine = (key: string) =>
    setItems((current) => current.map((i) => (i.key === key ? { ...i, qty: i.qty + 1 } : i)));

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
    const { set, editKey, comment } = picking;
    setItems((current) =>
      editKey
        ? current.map((line) => (line.key === editKey ? { ...line, picks, comment } : line))
        : [
            ...current,
            {
              key: `s${set.id}-${++setSeq.current}`,
              menuItemId: set.id,
              name: set.name,
              portion: portionOf(set.description),
              priceCzk: set.priceCzk,
              qty: 1,
              comment,
              picks,
            },
          ]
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

    const result = await createTableOrder({
      tableId,
      sessionId,
      requestId,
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
      push({ kind: "error", title: "Не сохранилось", message: result.error });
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

  const tile = (item: MenuItem, hint?: string | null) => {
    // A sushi set takes its comment in the sushi window (several sets — several lines).
    const isSet = !!setPickKind(item) && setCandidates(item).length > 0;
    const key = dishKey(item.id);
    return (
      <ItemTile
        key={item.id}
        item={item}
        hint={hint}
        qty={qtyById.get(item.id) ?? 0}
        comment={isSet ? undefined : lineByKey.get(key)?.comment}
        commentPlaceholder={sectionById.get(item.id) === "HOOKAH" ? "Вкус, крепость" : "Комментарий"}
        onComment={isSet ? undefined : (text) => setLineComment(key, text)}
        onAdd={() => add(item)}
        onMinus={() => minusTile(item)}
      />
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
    <div className="fixed inset-0 z-[90] flex flex-col bg-[#07070a]" role="dialog" aria-modal="true">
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
              placeholder="Поиск по меню…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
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

          {!query && sections.length > 1 ? (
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

          {!query && sectionCats.length > 1 ? (
            <div className="flex gap-2 overflow-x-auto pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {sectionCats.map((c) => {
                const { group, sub } = splitCatName(c.name);
                return (
                  <Pill key={c.id} active={activeCat?.id === c.id} onClick={() => setCatId(c.id)}>
                    {sub ?? group}
                  </Pill>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      {/* Tiles */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2.5">
        <div className="mx-auto max-w-md">
          {loading && !menu ? <div className="text-[13px] text-white/55">Загружаем меню…</div> : null}

          {query ? (
            // Search: matching dishes from every section.
            <div className="grid grid-cols-2 gap-1">{searchResults.map(({ item, hint }) => tile(item, hint))}</div>
          ) : activeCat ? (
            // The dishes of the category, two per row.
            <div className="grid grid-cols-2 gap-1">{activeCat.items.map((i) => tile(i))}</div>
          ) : null}

          {!loading && query && searchResults.length === 0 ? (
            <div className="rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[13px] text-white/60">
              Ничего не найдено.
            </div>
          ) : null}
        </div>
      </div>

      {/* The order in one line + send */}
      <div className="staff-safe-bottom border-t border-white/10 bg-[#0c0c11] px-3 pt-2">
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
          {orderCommentField}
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
            <div className="flex-1 space-y-1.5 overflow-y-auto px-3 pb-2">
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
                      <SmallQty qty={line.qty} onMinus={() => minusLine(line.key)} onPlus={() => plusLine(line.key)} />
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
                <div className="text-[11.5px] text-white/50">Выберите суши · {picking.set.priceCzk} Kč за сет</div>
              </div>
              <button
                type="button"
                onClick={() => setPicking(null)}
                className="h-8 shrink-0 rounded-lg border border-white/10 bg-white/5 px-3 text-[12px] font-semibold text-white/80"
              >
                Отмена
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-3 pb-2">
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
                {pickedCount === 0 ? "Выберите суши" : picking.editKey ? `Сохранить · ${pickedCount} шт.` : `Добавить · ${pickedCount} шт.`}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
