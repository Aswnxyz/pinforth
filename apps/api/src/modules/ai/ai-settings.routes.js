import { Router } from "express";
import { updateAiSettingsSchema } from "@pinforth/shared";
import { getAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { getMembership, requireOrgRole } from "../../middleware/require-org-role.js";
import { readAiSettings, writeAiSettings } from "./ai-workspace.js";

export const aiSettingsRoutes = Router({ mergeParams: true });

aiSettingsRoutes.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

aiSettingsRoutes.get("/", requireOrgRole(), async (req, res) => {
  const { organizationId } = getMembership(req);
  res.json({ success: true, data: await readAiSettings(organizationId) });
});

aiSettingsRoutes.patch("/", requireOrgRole("OWNER"), requireExpectedActor, async (req, res) => {
  const { organizationId } = getMembership(req);
  const { enabled } = updateAiSettingsSchema.parse(req.body);
  const data = await writeAiSettings(organizationId, getAuth(req).userId, enabled);
  res.json({ success: true, data });
});
