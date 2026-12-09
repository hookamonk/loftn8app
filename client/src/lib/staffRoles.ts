import type { StaffRole } from "@/providers/staffSession";
import type { MenuSection } from "@/types";

/**
 * Mirror of server/src/modules/staff/roles.ts — what each staff account sees
 * and may do. The server enforces it; the client only uses it to decide which
 * screen and which single button to show.
 */

export const STATION_LABEL: Record<MenuSection, string> = {
  DISHES: "Кухня",
  DRINKS: "Бар",
  HOOKAH: "Кальян",
};

const STATION_SCREEN_TITLE: Record<MenuSection, string> = {
  DISHES: "Кухня",
  DRINKS: "Бар",
  HOOKAH: "Кальянная зона",
};

export function roleLabel(role?: StaffRole | string | null) {
  switch (role) {
    case "WAITER":
      return "Официант";
    case "HOOKAH":
      return "Кальянщик";
    case "MANAGER":
      return "Менеджер";
    case "ADMIN":
      return "Администратор";
    case "KITCHEN":
      return "Кухня";
    case "BAR":
      return "Бар";
    case "HOOKAH_ZONE":
      return "Кальянная зона";
    default:
      return "Персонал";
  }
}

/** What a station tablet works on. The bar tablet takes the hookahs too. */
export function stationSectionsOfRole(role?: StaffRole | null): MenuSection[] {
  if (role === "KITCHEN") return ["DISHES"];
  if (role === "BAR") return ["DRINKS", "HOOKAH"];
  if (role === "HOOKAH_ZONE") return ["HOOKAH"];
  return [];
}

export function isStationRole(role?: StaffRole | null) {
  return stationSectionsOfRole(role).length > 0;
}

export function stationScreenTitle(role?: StaffRole | null) {
  if (role === "BAR") return "Бар · Кальяны";
  const station = stationSectionsOfRole(role)[0];
  return station ? STATION_SCREEN_TITLE[station] : roleLabel(role);
}

/** Where an account lands after login and when the app opens. */
export function homeForRole(role?: StaffRole | null) {
  if (role === "ADMIN") return "/staff/admin";
  if (isStationRole(role)) return "/staff/station";
  // The floor starts from the tables: one tap to any table, free or busy.
  if (role === "WAITER" || role === "MANAGER") return "/staff/tables";
  return "/staff/summary";
}

/**
 * Stations that take a new order with «Принять» before «Готово» (mirror of
 * roles.ts). The bar and the hookahs skip it: a new order shows only «Готово».
 */
export function needsAccept(section: MenuSection) {
  return section === "DISHES";
}

/** Not yet taken: a new kitchen ticket. A new bar / hookah ticket is already being made. */
export function waitsForAccept(ticket: { status: string; station: MenuSection }) {
  return ticket.status === "NEW" && needsAccept(ticket.station);
}

/** Being made: taken, or new at a station without «Принять». */
export function isBeingMade(ticket: { status: string; station: MenuSection }) {
  return ticket.status === "ACCEPTED" || (ticket.status === "NEW" && !needsAccept(ticket.station));
}

export function canPrepare(role: StaffRole | undefined, section: MenuSection) {
  if (role === "MANAGER") return true;
  if (section === "HOOKAH") return role === "BAR" || role === "HOOKAH_ZONE" || role === "HOOKAH";
  return stationSectionsOfRole(role)[0] === section;
}

export function canCancelItems(role?: StaffRole | null) {
  return role === "MANAGER";
}

export function canTakeOrderRequests(role?: StaffRole | null) {
  return role === "WAITER" || role === "MANAGER" || role === "ADMIN";
}

/** Menu sections the account may punch in. */
export function orderSectionsForRole(role?: StaffRole | null): MenuSection[] {
  if (isStationRole(role)) return [];
  if (role === "HOOKAH") return ["HOOKAH"];
  // Waiters punch hookahs too (the hookah goes on the table's bill).
  return ["DISHES", "DRINKS", "HOOKAH"];
}
