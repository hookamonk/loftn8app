import type { CallType, MenuSection, StaffRole } from "@prisma/client";

/**
 * Who does what on the floor. Every permission check of the staff API goes
 * through these helpers, so a role's reach is defined in one place.
 *
 *   WAITER       punches food, drinks and hookahs, is alerted when food and
 *                drinks are ready and carries them out, takes the bill (sees
 *                hookahs being made, does nothing with them)
 *   HOOKAH       punches hookahs, prepares and carries them, hookah calls only
 *   KITCHEN      tablet: accepts and finishes food tickets
 *   BAR          tablet: drink tickets on the left, hookah tickets and hookah
 *                calls on the right — there is no separate hookah-zone tablet
 *   HOOKAH_ZONE  tablet: hookah tickets and hookah calls (if one is ever set up)
 *   MANAGER      sees everything, can move any ticket, the only one who cancels
 *
 * «Готово» puts a ticket on its way to the table (see moveTicket) — nobody
 * marks «Выдано». A hookah is carried out by whoever made it.
 */

const ALL_SECTIONS: MenuSection[] = ["DISHES", "DRINKS", "HOOKAH"];

// Hookahs: the bar tablet, a hookah-zone tablet (if one is ever set up) and the hookah master.
const PREPARE_ROLES: Record<MenuSection, StaffRole[]> = {
  DISHES: ["KITCHEN"],
  DRINKS: ["BAR"],
  HOOKAH: ["BAR", "HOOKAH_ZONE", "HOOKAH"],
};

export const SECTION_LABEL: Record<MenuSection, string> = {
  DISHES: "Кухня",
  DRINKS: "Бар",
  HOOKAH: "Кальян",
};

/** What a station tablet works on. The bar tablet takes the hookahs too. */
export function stationSectionsOfRole(role: StaffRole): MenuSection[] {
  if (role === "KITCHEN") return ["DISHES"];
  if (role === "BAR") return ["DRINKS", "HOOKAH"];
  if (role === "HOOKAH_ZONE") return ["HOOKAH"];
  return [];
}

export function isStationRole(role: StaffRole) {
  return stationSectionsOfRole(role).length > 0;
}

/**
 * Stations that take a new order with «Принять» before «Готово». The bar and
 * the hookahs skip it — someone always stands there: a new order shows only
 * «Готово» and is never reminded. The kitchen keeps it.
 */
export function needsAccept(section: MenuSection) {
  return section === "DISHES";
}

export const ACCEPT_SECTIONS: MenuSection[] = ALL_SECTIONS.filter(needsAccept);

/** Roles that accept a ticket and mark it ready. */
export function prepareRolesFor(section: MenuSection): StaffRole[] {
  return [...PREPARE_ROLES[section]];
}

/** Roles alerted by a ready ticket, to carry it to the table. Nobody for a hookah: whoever made it carries it. */
export function carryRolesFor(section: MenuSection): StaffRole[] {
  return section === "HOOKAH" ? [] : ["WAITER"];
}

export function canPrepare(role: StaffRole, section: MenuSection) {
  return role === "MANAGER" || prepareRolesFor(section).includes(role);
}

export function canCancelItems(role: StaffRole) {
  return role === "MANAGER";
}

/** Station tickets shown on the role's order screen. */
export function ticketSectionsForRole(role: StaffRole): MenuSection[] {
  const stations = stationSectionsOfRole(role);
  if (stations.length) return stations;
  if (role === "HOOKAH") return ["HOOKAH"];
  // Waiters see hookahs too (status and ready time only — no button, no alert).
  return ALL_SECTIONS;
}

/** Menu sections the role may punch in at a table. Stations punch nothing. */
export function orderSectionsForRole(role: StaffRole): MenuSection[] {
  if (isStationRole(role)) return [];
  if (role === "HOOKAH") return ["HOOKAH"];
  // Waiters punch hookahs too (the hookah goes on the table's bill).
  return ALL_SECTIONS;
}

/**
 * Service calls each role answers. A guest asking to order (WAITER call) is not
 * listed here — it lands in the Orders tab of whoever takes order requests.
 */
export function callTypesForRole(role: StaffRole): CallType[] {
  if (role === "WAITER") return ["BILL", "HELP"];
  // Hookah calls: hookah masters and the tablet that takes the hookahs.
  if (role === "HOOKAH" || role === "HOOKAH_ZONE" || role === "BAR") return ["HOOKAH"];
  if (role === "MANAGER" || role === "ADMIN") return ["HOOKAH", "BILL", "HELP"];
  return [];
}

export function canTakeOrderRequests(role: StaffRole) {
  return role === "WAITER" || role === "MANAGER" || role === "ADMIN";
}

// The admin may answer anything but is never alerted (no beep, no push).
const ALERTED_ROLES: StaffRole[] = ["WAITER", "HOOKAH", "BAR", "HOOKAH_ZONE", "MANAGER"];

/**
 * Roles alerted by a guest's call of this type: a hookah call goes to whoever
 * makes the hookahs, everything else (an order request, the bill, help) to the
 * waiters. The manager hears all of it.
 */
export function rolesForCallType(type: CallType): StaffRole[] {
  return ALERTED_ROLES.filter((role) =>
    type === "WAITER" ? canTakeOrderRequests(role) : callTypesForRole(role).includes(type)
  );
}

/** Who sees and answers a station's «Позвать официанта». */
export function answersStationCalls(role: StaffRole) {
  return role === "WAITER" || role === "MANAGER" || role === "ADMIN";
}

/** Roles alerted by a station's «Позвать официанта». */
export const STATION_CALL_ALERT_ROLES: StaffRole[] = ALERTED_ROLES.filter(answersStationCalls);

/** Bills, payment confirmation, card ↔ cash. */
export function canHandlePayments(role: StaffRole) {
  return role === "WAITER" || role === "MANAGER" || role === "ADMIN";
}

/** Tables board and table detail. */
export function canWorkTables(role: StaffRole) {
  return !isStationRole(role);
}
