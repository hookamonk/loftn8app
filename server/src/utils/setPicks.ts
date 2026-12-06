/**
 * Sushi sets: when the staff punch one, they pick the sushi that go into it.
 * Every pick is its own 0 Kč line under the set, so the kitchen sees exactly
 * which rolls to make. Staff only — guests see the set, never the picks.
 *
 *   SUSHI SET …  → every sushi of the set's category
 *   SUSHI MENU … → the kind its description names: ura maki or fusion rolls
 *
 * The same file lives in server/src/utils and client/src/lib — keep them identical.
 */

export type SetPickKind = "any" | "uraMaki" | "fusion";

type Named = { name: string; description?: string | null };

const norm = (value: string) => value.trim().toUpperCase().replace(/\s+/g, " ");

/** A set itself (never a pick of another set). */
export function isSushiSet(name: string) {
  return /^SUSHI (SET|MENU)\b/.test(norm(name));
}

/** What a set lets the staff pick; null — not a set. */
export function setPickKind(item: Named): SetPickKind | null {
  const name = norm(item.name);
  if (/^SUSHI SET\b/.test(name)) return "any";
  if (!/^SUSHI MENU\b/.test(name)) return null;
  const text = (item.description ?? "").toLowerCase();
  const maki = /\bura\s*maki\b/.test(text);
  const fusion = /\bfusion\b/.test(text);
  if (maki && !fusion) return "uraMaki";
  if (fusion && !maki) return "fusion";
  return "any";
}

/** May this dish (from the set's own category) go into a set of this kind? */
export function fitsSet(kind: SetPickKind, item: Named) {
  const name = norm(item.name);
  if (isSushiSet(name)) return false;
  const fusion = /\bFUSION\b/.test(name);
  const maki = !fusion && /\bMAKI\b/.test(name);
  if (kind === "uraMaki") return maki;
  if (kind === "fusion") return fusion;
  return true;
}
