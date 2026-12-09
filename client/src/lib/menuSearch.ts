/**
 * The waiters' menu search. A dish is found by its English, Czech and Russian
 * name — with a typo, typed in the wrong keyboard layout, without diacritics,
 * by the start of any word («сл карт» → сладкий картофель). The name counts
 * more than the category or the description, a short name that the words
 * cover more than a long one. «2 кол» means two of the first hit.
 */

/** The category and the description count half, and only as typed (no typos). */
const EXTRA_WEIGHT = 0.5;
/** Up to this much more for a name the typed words cover whole («рис» → RICE before WOK FRIED RICE). */
const SHORT_NAME_BONUS = 10;

// The same keys on an English and a Russian keyboard.
const EN_KEYS = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU_KEYS = "йцукенгшщзхъфывапролджэячсмитьбюё";
const SWAP = new Map<string, string>();
for (let i = 0; i < EN_KEYS.length; i += 1) {
  SWAP.set(EN_KEYS[i], RU_KEYS[i]);
  SWAP.set(RU_KEYS[i], EN_KEYS[i]);
}

/** «сщдф» → «cola», «rjkf» → «кола». */
function swapLayout(text: string) {
  return Array.from(text.toLowerCase(), (char) => SWAP.get(char) ?? char).join("");
}

/** Lower case, no diacritics (ř → r, ё → е, й → и), apostrophes dropped, anything else splits words. */
function normalize(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const words = (text: string) => (text ? text.split(" ") : []);

/** Edit distance with swapped neighbours counted as one typo. */
function typoDistance(a: string, b: string) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => [i, ...Array<number>(cols - 1).fill(0)]);
  for (let j = 1; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** A word start typed with a typo: «бургр» ~ «бургер», «hendricks» ~ «hendrick». */
function typosAtStart(token: string, word: string) {
  let best = Infinity;
  for (let length = token.length - 1; length <= token.length + 1; length += 1) {
    if (length < 1 || length > word.length) continue;
    best = Math.min(best, typoDistance(token, word.slice(0, length)));
  }
  return best;
}

// A short Russian word in another case: «чая», «чаю» ~ «чай» (normalised «чаи»).
const ENDINGS = new Set("аяуюиыеоэ");
const sameWordOtherCase = (token: string, word: string) =>
  token.length === 3 &&
  word.length === 3 &&
  token.slice(0, 2) === word.slice(0, 2) &&
  ENDINGS.has(token[2]) &&
  ENDINGS.has(word[2]);

/** How well one typed word matches one word of the dish (0 = not at all). */
function tokenScore(token: string, word: string, typos: boolean) {
  if (word === token) return 100;
  // «кол»: КОЛА before КОЛИО — the more of the word typed, the better.
  if (word.startsWith(token)) return 80 + (20 * token.length) / word.length;
  if (token.length >= 3 && word.includes(token)) return 50;
  if (!typos) return 0;
  if (token.length >= 4) {
    const count = typosAtStart(token, word);
    // Equally many typos: the word closer in length wins («колу» → КОЛА, not КЛУБНИЧНЫЙ).
    if (count <= (token.length >= 7 ? 2 : 1)) return 40 - count * 10 - Math.min(5, Math.abs(word.length - token.length));
  }
  if (sameWordOtherCase(token, word)) return 30;
  return 0;
}

/** `name`: a word of the dish's name (full weight, typos allowed). */
type Word = { text: string; name: boolean };

export type SearchEntry<T> = { item: T; words: Word[]; nameLength: number; order: number };

/**
 * `names`: the dish's names in every language; `extra`: what else may find
 * it (its category, its description).
 */
export function buildSearchIndex<T>(
  dishes: Array<{ item: T; names: Array<string | null | undefined>; extra: Array<string | null | undefined> }>
): SearchEntry<T>[] {
  return dishes.map((dish, order) => {
    const names = dish.names.map((text) => words(normalize(text ?? ""))).filter((list) => list.length > 0);
    const extra = dish.extra.flatMap((text) => words(normalize(text ?? "")));
    return {
      item: dish.item,
      words: [
        ...names.flat().map((text) => ({ text, name: true })),
        ...extra.map((text) => ({ text, name: false })),
      ],
      // The shortest of its names, in words.
      nameLength: Math.min(...names.map((list) => list.length), Infinity),
      order,
    };
  });
}

/** Every typed word has to match some word of the dish. */
function entryScore(tokens: string[], entry: SearchEntry<unknown>) {
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const word of entry.words) {
      best = Math.max(best, word.name ? tokenScore(token, word.text, true) : tokenScore(token, word.text, false) * EXTRA_WEIGHT);
    }
    if (best === 0) return 0;
    total += best;
  }
  return total + (SHORT_NAME_BONUS * Math.min(tokens.length, entry.nameLength)) / entry.nameLength;
}

function rank<T>(index: SearchEntry<T>[], tokens: string[]): T[] {
  if (tokens.length === 0) return [];
  return index
    .map((entry) => ({ entry, score: entryScore(tokens, entry) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.order - b.entry.order)
    .map((hit) => hit.entry.item);
}

/**
 * Best first; equally good ones in menu order. The wrong keyboard layout is
 * tried only when the text as typed finds nothing: «бак» is BACARDI, never
 * what «,fr» would find.
 */
export function searchMenu<T>(index: SearchEntry<T>[], text: string): T[] {
  const typed = rank(index, words(normalize(text)));
  return typed.length > 0 ? typed : rank(index, words(normalize(swapLayout(text))));
}

/**
 * «2 кол», «2x кол», «2 х кол» → two of the first hit; anything else → one.
 * Up to 999, as the server takes («150 extra»: an EXTRA at 1 Kč, 150 of it).
 * A number alone is a dish («47» → MONKEY 47) until a space or «x» follows it.
 */
export function parseSearch(raw: string): { qty: number; text: string } {
  const parts = raw.trim().split(/\s+/);
  const head = parts[0].match(/^(\d{1,3})([xх×*])?$/iu);
  const qty = head ? Number(head[1]) : 0;
  if (!head || qty < 1 || (parts.length === 1 && !head[2] && !/\s$/.test(raw))) return { qty: 1, text: raw.trim() };
  const rest = parts.slice(1);
  if (!head[2] && /^[xх×*]$/iu.test(rest[0] ?? "")) rest.shift();
  return { qty, text: rest.join(" ") };
}
