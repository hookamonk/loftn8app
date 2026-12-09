import { Router } from "express";
import type { PaymentMethod, User } from "@prisma/client";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { isUniqueViolation, prisma } from "../../db/prisma";
import { userAuth } from "../../middleware/auth/userAuth";
import { issueUserCookie } from "../../middleware/auth/userCookie";
import { rateLimit } from "../../middleware/rateLimit";
import { validate } from "../../middleware/validate";
import { normalizeEmail, passwordMatches, publicUserSelect, serializeUser, type PublicUser } from "../auth/accountUser";
import { parsePaymentItemsJson } from "../payments/paymentAllocation";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { CASHBACK_PERCENT, effectiveAvailableAt } from "../../utils/loyalty";

export const accountRouter = Router();

const UpdateProfileSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // Optional: registration never asks for it, the guest may add it later.
  phone: z.string().trim().max(40).optional(),
  // Read-only: the address is the login (and what Google / Apple link by), so
  // it can't be changed here. Sent back unchanged it is accepted.
  // ("" = none, for an account without an address.)
  email: z.string().trim().max(200).optional(),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(6).max(200).optional(),
  newPassword: z.string().min(6).max(200),
});

// The receipts sheet lists the latest ones; older bills stay in the database.
const RECEIPTS_LIMIT = 50;

// Each try costs up to four bcrypt compares: counted per account (never per
// address — the whole venue shares one), so the current password can't be
// guessed and the server can't be kept busy with them.
const passwordChangeByAccount = rateLimit({
  windowMs: 15 * 60_000,
  max: 10,
  keyPrefix: "pw-change-user",
  key: (req) => req.user?.id ?? "",
  message: "Too many attempts. Please wait a few minutes.",
});

function normalizePhone(phone: string) {
  const compact = phone.replace(/\s+/g, "").trim();
  if (!compact) return "";
  if (compact.startsWith("+")) return compact;
  if (compact.startsWith("00")) return `+${compact.slice(2)}`;
  if (/^\d+$/.test(compact)) {
    if (compact.startsWith("420")) return `+${compact}`;
    return `+420${compact}`;
  }
  return compact;
}

function paymentMethodLabel(method: PaymentMethod) {
  return method === "CARD" ? "Card" : "Cash";
}

/** The profile screen's account: no missing values (empty strings), plus when it was created. */
function serializeAccountUser(user: PublicUser & Pick<User, "createdAt">) {
  return {
    ...serializeUser(user),
    phone: user.phone ?? "",
    email: user.email ?? "",
    createdAt: user.createdAt,
  };
}

function groupReceiptItems(items: ReturnType<typeof parsePaymentItemsJson>) {
  const itemMap = new Map<
    string,
    {
      key: string;
      name: string;
      nameCs: string | null;
      qty: number;
      totalCzk: number;
      comment?: string;
    }
  >();

  for (const item of items) {
    const key = `${item.menuItemId}:${item.comment ?? ""}`;
    const existing = itemMap.get(key);

    if (existing) {
      existing.qty += item.qty;
      existing.totalCzk += item.totalCzk;
      continue;
    }

    itemMap.set(key, {
      key,
      name: item.name,
      // Bills snapshotted before Czech names existed have none: the app shows `name`.
      nameCs: item.nameCs ?? null,
      qty: item.qty,
      totalCzk: item.totalCzk,
      comment: item.comment ?? undefined,
    });
  }

  return Array.from(itemMap.values());
}

accountRouter.get(
  "/overview",
  userAuth,
  asyncHandler(async (req, res) => {
    const user = req.user!;

    const [confirmations, loyaltyTransactions] = await Promise.all([
      prisma.paymentConfirmation.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: "desc" },
        take: RECEIPTS_LIMIT,
        include: {
          venue: {
            select: { id: true, slug: true, name: true },
          },
          loyaltyTxn: {
            select: { cashbackCzk: true },
          },
        },
      }),
      // All of them: the app sums the balance per venue from this history.
      prisma.loyaltyTransaction.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: "desc" },
        include: {
          venue: {
            select: { id: true, slug: true, name: true },
          },
        },
      }),
    ]);

    const receipts = confirmations
      .map((confirmation) => {
        const groupedItems = groupReceiptItems(parsePaymentItemsJson(confirmation.itemsJson));
        const itemCount = groupedItems.reduce((sum, item) => sum + item.qty, 0);

        return {
          id: confirmation.id,
          venue: confirmation.venue,
          method: confirmation.method,
          methodLabel: paymentMethodLabel(confirmation.method),
          amountCzk: confirmation.amountCzk,
          billTotalCzk: confirmation.billTotalCzk,
          loyaltyAppliedCzk: confirmation.loyaltyAppliedCzk,
          tipCzk: confirmation.tipCzk,
          cashbackEarnedCzk: confirmation.loyaltyTxn?.cashbackCzk ?? 0,
          closedAt: confirmation.createdAt,
          itemCount,
          items: groupedItems,
        };
      })
      .filter((entry) => entry.itemCount > 0 || entry.amountCzk > 0);

    const loyaltyHistory = loyaltyTransactions.map((txn) => {
      const availableAt = effectiveAvailableAt(txn);
      const redeemedAmountCzk = txn.redeemedAmountCzk ?? 0;
      const remainingCzk = Math.max(txn.cashbackCzk - redeemedAmountCzk, 0);
      const isAvailable = remainingCzk > 0 && availableAt.getTime() <= Date.now();

      let status: "available" | "pending" | "redeemed" | "partial" = "pending";
      if (remainingCzk === 0) status = "redeemed";
      else if (isAvailable) status = "available";
      else if (redeemedAmountCzk > 0) status = "partial";

      return {
        id: txn.id,
        venue: txn.venue,
        createdAt: txn.createdAt,
        availableAt,
        baseAmountCzk: txn.baseAmountCzk,
        cashbackCzk: txn.cashbackCzk,
        redeemedAmountCzk,
        remainingCzk,
        status,
      };
    });

    // No account-wide balance: cashback is earned and spent per venue.
    res.json({
      ok: true,
      user: serializeAccountUser(user),
      loyalty: {
        cashbackPercent: CASHBACK_PERCENT,
        history: loyaltyHistory,
      },
      receipts,
    });
  })
);

accountRouter.patch(
  "/me",
  userAuth,
  validate(UpdateProfileSchema),
  asyncHandler(async (req, res) => {
    const authUser = req.user!;
    const body = req.body as z.infer<typeof UpdateProfileSchema>;
    const phone = normalizePhone(body.phone ?? "") || null;

    if (body.email !== undefined && normalizeEmail(body.email) !== normalizeEmail(authUser.email)) {
      throw new HttpError(400, "EMAIL_CHANGE_NOT_ALLOWED", "Email cannot be changed");
    }

    let updatedUser;
    try {
      updatedUser = await prisma.user.update({
        where: { id: authUser.id },
        data: { name: body.name, phone },
        select: { ...publicUserSelect, createdAt: true },
      });
    } catch (error) {
      // The phone is the only unique field written here. Many guests have
      // none (null never clashes); a real number may belong to another account.
      if (isUniqueViolation(error)) {
        throw new HttpError(409, "PHONE_IN_USE", "Phone is already used by another account");
      }
      throw error;
    }

    res.json({
      ok: true,
      user: serializeAccountUser(updatedUser),
    });
  })
);

accountRouter.post(
  "/change-password",
  userAuth,
  passwordChangeByAccount,
  validate(ChangePasswordSchema),
  asyncHandler(async (req, res) => {
    const authUser = req.user!;
    const input = req.body as z.infer<typeof ChangePasswordSchema>;
    const currentPassword = input.currentPassword ?? "";
    const newPassword = input.newPassword;

    if (authUser.passwordHash) {
      if (!currentPassword) {
        throw new HttpError(400, "CURRENT_PASSWORD_REQUIRED", "Current password is required");
      }

      const ok = await passwordMatches(currentPassword, authUser.passwordHash);
      if (!ok) {
        throw new HttpError(400, "PASSWORD_INVALID", "Current password is invalid");
      }
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    // Every other device is signed out; this one keeps going with a fresh cookie.
    const updated = await prisma.user.update({
      where: { id: authUser.id },
      data: { passwordHash, sessionVersion: { increment: 1 } },
      select: { id: true, sessionVersion: true },
    });
    issueUserCookie(res, updated);

    res.json({ ok: true });
  })
);
