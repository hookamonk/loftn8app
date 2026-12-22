import { getCurrentShift } from "@/lib/staffApi";
import { homeForRole } from "@/lib/staffRoles";
import type { StaffRole } from "@/providers/staffSession";

export const SHIFT_PATH = "/staff/summary";

// The app must not hang on a slow answer: past this it opens as before.
const SHIFT_CHECK_MS = 4000;

/** The floor's own screen once the shift is open (waiter, manager), else null. */
export function floorHome(role?: StaffRole | null) {
  return role === "WAITER" || role === "MANAGER" ? homeForRole(role) : null;
}

/**
 * The screen the app opens on. The floor (waiter, manager) opens on «Смена»
 * while no shift is open — opening it is the first thing to do — and on
 * «Столы» once it is. Every other account: its own screen, as before. No
 * answer about the shift in time: «Столы», as before.
 */
export async function startPathFor(role?: StaffRole | null): Promise<string> {
  const home = homeForRole(role);
  if (!floorHome(role)) return home;
  const noShift = await Promise.race([
    getCurrentShift().then((r) => r.ok && r.data.shift === null),
    new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), SHIFT_CHECK_MS)),
  ]);
  return noShift ? SHIFT_PATH : home;
}
