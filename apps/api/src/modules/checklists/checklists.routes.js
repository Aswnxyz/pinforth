import {
  copyChecklistSchema,
  createChecklistItemSchema,
  orderChecklistSchema,
  setChecklistCheckSchema,
  updateChecklistItemSchema,
} from "@pinforth/shared";
import { Router } from "express";
import { z } from "zod";
import { notFound } from "../../lib/errors.js";
import { getAuth } from "../../middleware/require-auth.js";
import { getEnvironment } from "../../middleware/require-environment.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { requireMembershipRole } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { requireVerifiedEmail } from "../../middleware/require-verified-email.js";
import {
  archiveChecklistItem,
  copyChecklist,
  createChecklistItem,
  getDeploymentChecklist,
  listChecklist,
  reorderChecklist,
  setChecklistCheck,
  updateChecklistItem,
} from "./checklists.service.js";

export const checklistRoutes = Router({ mergeParams: true });
export const deploymentChecklistRoutes = Router({ mergeParams: true });
const memberWrite = [requireVerifiedEmail, requireExpectedActor];
const managerWrite = [requireMembershipRole("OWNER", "ADMIN"), ...memberWrite];
const idSchema = z.uuid().transform((value) => value.toLowerCase());
const emptyBody = z.strictObject({}).optional();

function parseId(value, message) {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw notFound(message);
  return parsed.data;
}

const itemId = (req) => parseId(req.params.itemId, "Checklist item not found");
const deploymentId = (req) => parseId(req.params.deploymentId, "Deployment not found");

checklistRoutes.get("/", async (req, res) => {
  const data = await listChecklist(getProject(req).id);
  res.json({ success: true, data });
});

checklistRoutes.post("/", managerWrite, async (req, res) => {
  const input = createChecklistItemSchema.parse(req.body);
  const data = await createChecklistItem(getProject(req), getAuth(req).userId, input);
  res.status(201).json({ success: true, data });
});

checklistRoutes.post("/order", managerWrite, async (req, res) => {
  const { itemIds } = orderChecklistSchema.parse(req.body);
  const data = await reorderChecklist(getProject(req), getAuth(req).userId, itemIds);
  res.json({ success: true, data });
});

checklistRoutes.patch("/:itemId", managerWrite, async (req, res) => {
  const input = updateChecklistItemSchema.parse(req.body);
  const data = await updateChecklistItem(getProject(req), getAuth(req).userId, itemId(req), input);
  res.json({ success: true, data });
});

checklistRoutes.post("/:itemId/archive", managerWrite, async (req, res) => {
  emptyBody.parse(req.body);
  const data = await archiveChecklistItem(getProject(req), getAuth(req).userId, itemId(req));
  res.json({ success: true, data });
});

deploymentChecklistRoutes.get("/", async (req, res) => {
  const data = await getDeploymentChecklist(getProject(req).id, getEnvironment(req).id, deploymentId(req));
  res.json({ success: true, data });
});

deploymentChecklistRoutes.put("/:itemId", memberWrite, async (req, res) => {
  const input = setChecklistCheckSchema.parse(req.body);
  const data = await setChecklistCheck(
    getProject(req), getEnvironment(req).id, deploymentId(req), itemId(req), getAuth(req).userId, input,
  );
  res.json({ success: true, data });
});

deploymentChecklistRoutes.post("/copy", memberWrite, async (req, res) => {
  const { fromDeploymentId } = copyChecklistSchema.parse(req.body);
  const data = await copyChecklist(
    getProject(req), getEnvironment(req).id, deploymentId(req), getAuth(req).userId, fromDeploymentId,
  );
  res.json({ success: true, data });
});
