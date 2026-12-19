import { createOrganizationSchema, updateOrganizationSchema } from "@pinforth/shared";
import { Router } from "express";
import { getAuth, requireAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { getMembership, requireOrgRole } from "../../middleware/require-org-role.js";
import { requireVerifiedEmail } from "../../middleware/require-verified-email.js";
import { aiSettingsRoutes } from "../ai/ai-settings.routes.js";
import { approvalCountHandler } from "../approvals/approvals.routes.js";
import projectRoutes from "../projects/projects.routes.js";
import memberRoutes from "./members.routes.js";
import { getWorkspaceOverview } from "./workspace-overview.service.js";
import {
  createOrganization,
  getOrganization,
  listMyOrganizations,
  updateOrganization,
} from "./organizations.service.js";

const router = Router();

router.use(requireAuth);

router.post("/", async (req, res) => {
  const input = createOrganizationSchema.parse(req.body);
  const organization = await createOrganization(getAuth(req).userId, input);

  res.status(201).json({ success: true, data: { organization } });
});

router.get("/", async (req, res) => {
  const organizations = await listMyOrganizations(getAuth(req).userId);

  res.status(200).json({ success: true, data: { organizations } });
});

router.get("/:orgId", requireOrgRole(), async (req, res) => {
  const { organizationId, role } = getMembership(req);
  const organization = await getOrganization(organizationId, role);

  res.status(200).json({ success: true, data: { organization } });
});

// The existing name-only request keeps its original authentication requirements.
const whenUpdatingQaPolicy = (middleware) => (req, res, next) =>
  req.body?.qaRequiredForTests !== undefined ? middleware(req, res, next) : next();

router.patch("/:orgId", requireOrgRole("OWNER", "ADMIN"),
  whenUpdatingQaPolicy(requireExpectedActor), whenUpdatingQaPolicy(requireVerifiedEmail), async (req, res) => {
    const input = updateOrganizationSchema.parse(req.body);
    const organization = await updateOrganization(getMembership(req).organizationId, getAuth(req).userId, input);

    res.status(200).json({ success: true, data: { organization } });
  }
);

// Membership is checked once here; the nested routers check roles per route.
router.use("/:orgId/members", requireOrgRole(), memberRoutes);
router.use("/:orgId/projects", requireOrgRole(), projectRoutes);
router.use("/:orgId/ai-settings", aiSettingsRoutes);
router.get("/:orgId/approval-count", requireOrgRole(), approvalCountHandler);
router.get("/:orgId/overview", requireOrgRole(), async (req, res) => {
  const { id, organizationId } = getMembership(req);
  const data = await getWorkspaceOverview(organizationId, id);
  res.set("Cache-Control", "no-store").status(200).json({ success: true, data });
});

export default router;
