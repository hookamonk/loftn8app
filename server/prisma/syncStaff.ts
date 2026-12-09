/**
 * Create / update the staff logins of every venue from env — nothing else
 * (menu, tables and orders are not touched; the full seed is for a fresh
 * development database only).
 *
 *   npm run staff:sync          (Render shell: npm run staff:sync:built)
 *
 * For each of Žižkov, Garden and Nekázanka: waiter, hookah, manager and the
 * three station iPads (kitchen, bar, hookah zone). Credentials come from
 * STAFF_<VENUE>_<ROLE>_USERNAME / _PASSWORD, e.g. STAFF_GARDEN_KITCHEN_PASSWORD.
 * A role without a password is skipped, never given a weak one — except with
 * NODE_ENV=development, where a NEW account gets `<username>_1234`. An
 * existing account's password changes only through its env variable; a new
 * password logs that account out on every device (the same one changes
 * nothing). A password shorter than 10 characters is applied with a warning.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { upsertVenueStaffAccounts } from "./staffAccounts";

const prisma = new PrismaClient();

const VENUES = [
  { slug: "zizkov", envPrefix: "ZIZKOV", aliases: ["pilot"] },
  { slug: "garden", envPrefix: "GARDEN", aliases: [] as string[] },
  { slug: "nekazanka", envPrefix: "NEKAZANKA", aliases: [] as string[] },
];

async function main() {
  // `<username>_1234` only on a developer's machine (same rule as the seed):
  // a shell where NODE_ENV is simply unset must not hand out weak passwords.
  const allowDefaultPasswords = process.env.NODE_ENV === "development";
  let skipped = 0;
  let weak = 0;

  for (const def of VENUES) {
    const venue = await prisma.venue.findFirst({
      where: { slug: { in: [def.slug, ...def.aliases] } },
      orderBy: { id: "asc" },
      select: { id: true, slug: true, name: true },
    });
    if (!venue) {
      console.warn(`⚠️  ${def.slug}: точка не найдена в базе — пропущена (сначала npm run prisma:seed)`);
      continue;
    }

    const results = await upsertVenueStaffAccounts(prisma, {
      venueId: venue.id,
      venueSlug: def.slug,
      envPrefix: def.envPrefix,
      allowDefaultPasswords,
    });

    console.log(`\n${venue.name}`);
    for (const r of results) {
      const mark = r.status === "skipped" || r.warning ? "⚠️ " : "✅";
      if (r.status === "skipped") skipped += 1;
      if (r.warning) weak += 1;
      const notes = [r.note, r.warning].filter(Boolean).map((text) => ` · ${text}`).join("");
      console.log(`  ${mark} ${r.label.padEnd(24)} ${r.username.padEnd(24)} ${r.status}${notes}`);
    }
  }

  const problems = [skipped ? `пропущено: ${skipped}` : "", weak ? `слабых паролей: ${weak}` : ""].filter(Boolean);
  console.log(problems.length ? `\nГотово, ${problems.join(", ")}.` : "\nГотово.");
}

main()
  .catch((e) => {
    console.error("❌ staff:sync failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
