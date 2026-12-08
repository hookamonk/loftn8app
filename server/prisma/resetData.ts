/**
 * Fresh-start data reset — LOCAL DATABASES ONLY.
 *
 * Wipes all runtime / user data (guest accounts, sessions, shifts, orders,
 * station tickets, guest and station calls, payments, loyalty, ratings, OTP
 * codes, push subscriptions) so the app behaves like brand new — WITHOUT
 * touching configuration that the app needs to run: venues, tables, menu
 * categories/items and staff logins.
 *
 * Refuses unless DATABASE_URL points at localhost / 127.0.0.1 AND the
 * `--wipe-all-data` flag is given:
 *
 *   npm run prisma:reset -- --wipe-all-data
 *
 * Only two relations cascade (a sushi set's picks with their set line, guest
 * push subscriptions with their account); everything else is removed
 * children-first inside a single transaction. If any FK ordering is wrong the
 * whole thing rolls back and nothing is changed.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

function assertLocalWipeAllowed() {
  if (!process.argv.includes("--wipe-all-data")) {
    throw new Error("Refusing to wipe: add --wipe-all-data to confirm (npm run prisma:reset -- --wipe-all-data).");
  }
  let host = "";
  try {
    host = new URL(process.env.DATABASE_URL ?? "").hostname;
  } catch {
    // unparsable URL → refused below
  }
  if (!LOCAL_HOSTS.includes(host)) {
    throw new Error(`Refusing to wipe: DATABASE_URL host is "${host || "unknown"}" — only localhost / 127.0.0.1 may be wiped.`);
  }
}

const prisma = new PrismaClient();

async function counts() {
  const [
    users,
    sessions,
    shifts,
    orders,
    calls,
    payments,
    loyalty,
    ratings,
    pushSubs,
    stationCalls,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.guestSession.count(),
    prisma.shift.count(),
    prisma.order.count(),
    prisma.staffCall.count(),
    prisma.paymentRequest.count(),
    prisma.loyaltyTransaction.count(),
    prisma.rating.count(),
    prisma.staffPushSubscription.count(),
    prisma.stationCall.count(),
  ]);
  return { users, sessions, shifts, orders, calls, payments, loyalty, ratings, pushSubs, stationCalls };
}

async function main() {
  assertLocalWipeAllowed();

  const before = await counts();
  console.log("→ before:", before);

  // Preserved config (NOT deleted):
  const [venues, tables, categories, items, staff] = await Promise.all([
    prisma.venue.count(),
    prisma.table.count(),
    prisma.menuCategory.count(),
    prisma.menuItem.count(),
    prisma.staffUser.count(),
  ]);
  console.log("→ keeping config:", { venues, tables, categories, items, staff });

  // Children first → parents (almost nothing cascades), so order matters.
  await prisma.$transaction([
    prisma.loyaltyAdjustment.deleteMany({}),
    prisma.loyaltyTransaction.deleteMany({}),
    prisma.paymentConfirmation.deleteMany({}),
    prisma.paymentRequest.deleteMany({}),
    prisma.orderItemCancellation.deleteMany({}),
    prisma.orderItem.deleteMany({}),
    prisma.stationTicket.deleteMany({}),
    prisma.order.deleteMany({}),
    prisma.staffCall.deleteMany({}),
    prisma.stationCall.deleteMany({}),
    prisma.rating.deleteMany({}),
    prisma.shiftParticipant.deleteMany({}),
    prisma.guestSession.deleteMany({}),
    prisma.shift.deleteMany({}),
    prisma.otpCode.deleteMany({}),
    prisma.staffPushSubscription.deleteMany({}),
    prisma.guestPushSubscription.deleteMany({}),
    prisma.user.deleteMany({}),
  ]);

  const after = await counts();
  console.log("→ after:", after);
  console.log("✅ Data reset done — venues, tables, menu and staff logins kept intact.");
}

main()
  .catch((e) => {
    console.error("❌ Reset failed (no changes committed):", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });