type PaymentItemSnapshot = {
  orderItemId: string;
  menuItemId: number;
  name: string;
  /** Czech name for the guest app; older snapshots don't have it. */
  nameCs?: string | null;
  qty: number;
  unitPriceCzk: number;
  totalCzk: number;
  comment?: string;
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parsePaymentItemsJson(value: unknown): PaymentItemSnapshot[] {
  if (!Array.isArray(value)) return [];

  const result: PaymentItemSnapshot[] = [];

  for (const entry of value) {
    const item = asObject(entry);
    if (!item) continue;

    const orderItemId = typeof item.orderItemId === "string" ? item.orderItemId : null;
    const menuItemId = typeof item.menuItemId === "number" ? item.menuItemId : null;
    const name = typeof item.name === "string" ? item.name : null;
    const qty = typeof item.qty === "number" ? item.qty : null;
    const unitPriceCzk = typeof item.unitPriceCzk === "number" ? item.unitPriceCzk : null;
    const totalCzk = typeof item.totalCzk === "number" ? item.totalCzk : null;
    const comment = typeof item.comment === "string" ? item.comment : undefined;

    if (!orderItemId || !menuItemId || !name || !qty || !unitPriceCzk || totalCzk == null) continue;

    result.push({
      orderItemId,
      menuItemId,
      name,
      // Kept only when the snapshot has it (lines written before it existed don't).
      ...("nameCs" in item ? { nameCs: typeof item.nameCs === "string" ? item.nameCs : null } : {}),
      qty,
      unitPriceCzk,
      totalCzk,
      comment,
    });
  }

  return result;
}

export function latestLegacyPaymentCutoff(
  payments: Array<{
    status: string;
    createdAt: Date | string;
    confirmedAt?: Date | string | null;
    itemsJson?: unknown;
    confirmation?: { itemsJson?: unknown; createdAt?: Date | string | null } | null;
  }>
) {
  return payments.reduce((latest, payment) => {
    if (payment.status !== "CONFIRMED") return latest;

    const items = parsePaymentItemsJson(payment.confirmation?.itemsJson ?? payment.itemsJson);
    if (items.length > 0) return latest;

    const ts = new Date(
      payment.confirmedAt ?? payment.confirmation?.createdAt ?? payment.createdAt
    ).getTime();
    return Number.isFinite(ts) && ts > latest ? ts : latest;
  }, 0);
}

export function paidQtyByOrderItemId(
  payments: Array<{
    status: string;
    itemsJson?: unknown;
    confirmation?: { itemsJson?: unknown } | null;
  }>
) {
  const map = new Map<string, number>();

  for (const payment of payments) {
    if (payment.status !== "CONFIRMED") continue;

    const items = parsePaymentItemsJson(payment.confirmation?.itemsJson ?? payment.itemsJson);
    for (const item of items) {
      map.set(item.orderItemId, (map.get(item.orderItemId) ?? 0) + item.qty);
    }
  }

  return map;
}

type PaymentLike = {
  status: string;
  createdAt: Date | string;
  confirmedAt?: Date | string | null;
  itemsJson?: unknown;
  confirmation?: { itemsJson?: unknown; createdAt?: Date | string | null } | null;
};

/**
 * The lines of a tab still owed, with how many of each: cancelled orders and
 * orders settled by an old whole-bill payment are skipped, a free line (a side
 * punched to a dish, 0 Kč) is never owed, and what confirmed bills already
 * paid is taken off. The one rule behind the guest's bill, the waiter's bill
 * and "is everything paid".
 */
export function unpaidLines<
  O extends {
    createdAt: Date | string;
    status: string;
    items: Array<{ id: string; qty: number; priceCzk: number }>;
  },
>(orders: O[], payments: PaymentLike[]): Array<{ order: O; item: O["items"][number]; qty: number }> {
  const legacyCutoff = latestLegacyPaymentCutoff(payments);
  const paidQtyMap = paidQtyByOrderItemId(payments);
  const lines: Array<{ order: O; item: O["items"][number]; qty: number }> = [];

  for (const order of orders) {
    if (order.status === "CANCELLED") continue;
    if (legacyCutoff && !(new Date(order.createdAt).getTime() > legacyCutoff)) continue;

    for (const item of order.items) {
      if (item.priceCzk <= 0) continue;
      const qty = Math.max(item.qty - (paidQtyMap.get(item.id) ?? 0), 0);
      if (qty > 0) lines.push({ order, item, qty });
    }
  }

  return lines;
}
