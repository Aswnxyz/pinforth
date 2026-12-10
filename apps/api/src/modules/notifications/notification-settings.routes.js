import { notificationKinds, updateNotificationSettingsSchema } from "@pinforth/shared";
import { Router } from "express";
import { AppError } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { getAuth, requireAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";

export const notificationSettingsRoutes = Router();

notificationSettingsRoutes.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
}, requireAuth);

async function readSettings(db, userId) {
  const preferences = await db.notificationPreference.findMany({
    where: { userId }, select: { kind: true, enabled: true },
  });
  const enabled = new Map(preferences.map(row => [row.kind, row.enabled]));
  return { settings: Object.fromEntries(notificationKinds.map(kind => [kind, enabled.get(kind) ?? true])) };
}

function requireSettingsActor(req, res, next) {
  if (req.get("X-Pinforth-Expected-Actor") === undefined) {
    throw new AppError(409, "AUTH_ACTOR_MISMATCH", "Check the signed-in account and try again");
  }
  return requireExpectedActor(req, res, next);
}

notificationSettingsRoutes.get("/", async (req, res) => {
  res.json({ success: true, data: await readSettings(prisma, getAuth(req).userId) });
});

notificationSettingsRoutes.patch("/", requireSettingsActor, async (req, res) => {
  const { userId } = getAuth(req);
  const input = updateNotificationSettingsSchema.parse(req.body);
  const data = await prisma.$transaction(async (tx) => {
    for (const kind of notificationKinds) {
      const enabled = input[kind];
      if (enabled === undefined) continue;
      await tx.notificationPreference.upsert({
        where: { userId_kind: { userId, kind } },
        create: { userId, kind, enabled },
        update: { enabled },
      });
    }
    return readSettings(tx, userId);
  });
  res.json({ success: true, data });
});
