import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
import { userAuth } from "../../middleware/auth/userAuth";
import {
  MAX_PUSH_SUBSCRIPTIONS,
  PushEndpointSchema,
  PushSubscriptionSchema,
  assertAllowedPushEndpoint,
  sendVapidPublicKey,
} from "../push/webPushSender";

/**
 * Web-push subscriptions for registered guests. Mounted under /guest/push.
 * Only the account cookie is required — a guest may (re)subscribe from the
 * cabinet without an open table session.
 */
export const guestPushRouter = Router();

guestPushRouter.get("/vapid-public-key", sendVapidPublicKey);

const SubscribeSchema = PushSubscriptionSchema.extend({
  // Optional so the service worker can re-register a rotated subscription
  // without knowing the guest's language; the app fixes it on next launch.
  lang: z.enum(["cs", "en"]).optional(),
});

guestPushRouter.post(
  "/subscribe",
  userAuth,
  validate(SubscribeSchema),
  asyncHandler(async (req, res) => {
    const sub = req.body as z.infer<typeof SubscribeSchema>;
    const userId = req.user!.id;
    const userAgent = String(req.headers["user-agent"] ?? "");

    assertAllowedPushEndpoint(sub.endpoint);

    await prisma.guestPushSubscription.upsert({
      where: { endpoint: sub.endpoint },
      update: {
        userId,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent,
        ...(sub.lang ? { lang: sub.lang } : {}),
      },
      create: {
        userId,
        endpoint: sub.endpoint,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent,
        lang: sub.lang ?? "cs",
      },
    });

    // Keep the guest's newest devices only.
    const stale = await prisma.guestPushSubscription.findMany({
      where: { userId },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      skip: MAX_PUSH_SUBSCRIPTIONS,
      select: { id: true },
    });
    if (stale.length) {
      await prisma.guestPushSubscription.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
    }

    res.json({ ok: true });
  })
);

guestPushRouter.post(
  "/unsubscribe",
  userAuth,
  validate(PushEndpointSchema),
  asyncHandler(async (req, res) => {
    const { endpoint } = req.body as z.infer<typeof PushEndpointSchema>;
    // Only the owner may remove their own device.
    await prisma.guestPushSubscription
      .deleteMany({ where: { endpoint, userId: req.user!.id } })
      .catch(() => {});
    res.json({ ok: true });
  })
);
