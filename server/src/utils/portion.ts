// The portion from a menu description ("… / 0,33L", "200g", "300 g (2,6,11)").
// The same beer or spirit is on the menu in several sizes under one name
// (ZACAPA 23 0,04L and 1L), so a ticket that says only the name is ambiguous.
// Only a last part that IS the portion counts — «…fries and Coca-Cola 0,3l»
// on a burger is not one. Keep in step with client/src/lib/portion.ts.
const PORTION_RE = /^(\d+(?:[.,]\d+)?\s*(?:ml|cl|l|kg|g|pcs|ks))\.?(?:\s*\([\d,\s]+\))?$/i;

export function portionOf(description: string | null | undefined): string | null {
  if (!description) return null;
  const tail = description.split("/").pop()?.trim() ?? "";
  return tail.match(PORTION_RE)?.[1] ?? null;
}
