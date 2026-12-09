import type { PrismaClient, StaffRole } from "@prisma/client";
import bcrypt from "bcryptjs";

/**
 * The shared staff logins of one venue: one account per role, credentials from
 * env (STAFF_<VENUE>_<ROLE>_USERNAME / _PASSWORD). Used by the full seed and by
 * `npm run staff:sync`, which touches staff accounts only.
 */
const VENUE_STAFF_ROLES: Array<{ role: StaffRole; key: string; label: string }> = [
  { role: "WAITER", key: "WAITER", label: "официанты" },
  { role: "HOOKAH", key: "HOOKAH", label: "кальянщики" },
  { role: "MANAGER", key: "MANAGER", label: "менеджер" },
  { role: "KITCHEN", key: "KITCHEN", label: "кухня (айпад)" },
  { role: "BAR", key: "BAR", label: "бар (айпад)" },
  { role: "HOOKAH_ZONE", key: "HOOKAH_ZONE", label: "кальянная зона (айпад)" },
];

export type StaffAccountResult = {
  role: StaffRole;
  label: string;
  username: string;
  status: "created" | "updated" | "skipped";
  note?: string;
  /** Applied, but the password is weak: shown with a warning mark. */
  warning?: string;
};

/** Cost of every stored staff hash (the login compares unknown logins against one of the same cost). */
const BCRYPT_ROUNDS = 10;

// A shared login typed on many phones needs a real password. Shorter ones
// (production may have some today) still work; the sync only warns.
const STAFF_PASSWORD_MIN_LENGTH = 10;
const EXAMPLE_PASSWORD = "change_me_strong"; // the placeholder in .env.example

function weakPasswordWarning(password: string) {
  if (password === EXAMPLE_PASSWORD) return "пароль из .env.example — смените";
  if (password.length < STAFF_PASSWORD_MIN_LENGTH) {
    return `пароль короче ${STAFF_PASSWORD_MIN_LENGTH} символов — смените`;
  }
  return undefined;
}

/**
 * What to write to set `password` on an existing account, or null when it is
 * already its password: re-running the sync must not log a venue out. A new
 * password bumps sessionVersion, so every device signed in with the old one
 * has to log in again.
 */
async function passwordChange(password: string, currentHash: string) {
  if (await bcrypt.compare(password, currentHash)) return null;
  return { passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS), sessionVersion: { increment: 1 } };
}

export async function upsertVenueStaffAccounts(
  prisma: PrismaClient,
  params: {
    venueId: number;
    venueSlug: string;
    envPrefix: string;
    /** Fall back to `<username>_1234` for a NEW account when no password is set (dev only). */
    allowDefaultPasswords: boolean;
  }
): Promise<StaffAccountResult[]> {
  const results: StaffAccountResult[] = [];

  for (const def of VENUE_STAFF_ROLES) {
    const username =
      process.env[`STAFF_${params.envPrefix}_${def.key}_USERNAME`]?.trim() ||
      `${params.venueSlug}_${def.key.toLowerCase()}`;
    const envPassword = process.env[`STAFF_${params.envPrefix}_${def.key}_PASSWORD`];
    const password = envPassword || (params.allowDefaultPasswords ? `${username}_1234` : null);

    if (!password) {
      results.push({
        role: def.role,
        label: def.label,
        username,
        status: "skipped",
        note: `нет STAFF_${params.envPrefix}_${def.key}_PASSWORD`,
      });
      continue;
    }

    const taken = await prisma.staffUser.findUnique({
      where: { username },
      select: { id: true, venueId: true, role: true, passwordHash: true },
    });
    if (taken && (taken.role === "ADMIN" || taken.venueId !== params.venueId)) {
      results.push({
        role: def.role,
        label: def.label,
        username,
        status: "skipped",
        note: taken.role === "ADMIN" ? "логин занят админом" : "логин занят на другой точке",
      });
      continue;
    }
    // A default password is only ever given to a NEW account: an existing
    // one keeps its password unless the env variable sets one explicitly.
    if (taken && !envPassword) {
      results.push({
        role: def.role,
        label: def.label,
        username,
        status: "skipped",
        note: `уже есть; пароль не меняется без STAFF_${params.envPrefix}_${def.key}_PASSWORD`,
      });
      continue;
    }

    // The `<username>_1234` default exists on a developer's machine only.
    const warning = envPassword ? weakPasswordWarning(envPassword) : undefined;

    if (taken) {
      const change = await passwordChange(password, taken.passwordHash);
      await prisma.staffUser.update({
        where: { id: taken.id },
        // isActive is left alone: an account someone disabled stays disabled.
        data: { role: def.role, venueId: params.venueId, ...change },
      });
      results.push({
        role: def.role,
        label: def.label,
        username,
        status: "updated",
        note: change ? "пароль сменён — на всех устройствах нужно войти заново" : "пароль прежний",
        warning,
      });
      continue;
    }

    await prisma.staffUser.create({
      data: {
        role: def.role,
        venueId: params.venueId,
        username,
        passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
        isActive: true,
      },
    });
    results.push({
      role: def.role,
      label: def.label,
      username,
      status: "created",
      note: envPassword ? undefined : "пароль по умолчанию",
      warning,
    });
  }

  return results;
}

export const ADMIN_PASSWORD_MIN_LENGTH = 12;

/**
 * STAFF_ADMIN_PASSWORD, or null when it is not set. There is no default admin
 * password, and a short one is refused outright.
 */
export function adminPasswordFromEnv(): string | null {
  const password = process.env.STAFF_ADMIN_PASSWORD;
  if (!password) return null;
  if (password.length < ADMIN_PASSWORD_MIN_LENGTH) {
    throw new Error(`STAFF_ADMIN_PASSWORD must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`);
  }
  return password;
}

/**
 * Create the global ADMIN, or make the account ADMIN again with this password
 * (active, on `venueId`). The same password again keeps its devices signed in;
 * a new one signs them all out.
 */
export async function upsertAdminAccount(
  prisma: PrismaClient,
  params: { username: string; password: string; venueId: number }
): Promise<{ created: boolean; passwordChanged: boolean }> {
  const existing = await prisma.staffUser.findUnique({
    where: { username: params.username },
    select: { id: true, passwordHash: true },
  });
  if (!existing) {
    await prisma.staffUser.create({
      data: {
        role: "ADMIN",
        venueId: params.venueId,
        username: params.username,
        passwordHash: await bcrypt.hash(params.password, BCRYPT_ROUNDS),
        isActive: true,
      },
    });
    return { created: true, passwordChanged: true };
  }

  const change = await passwordChange(params.password, existing.passwordHash);
  await prisma.staffUser.update({
    where: { id: existing.id },
    data: { role: "ADMIN", venueId: params.venueId, isActive: true, ...change },
  });
  return { created: false, passwordChanged: !!change };
}
