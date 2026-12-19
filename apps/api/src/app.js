import { deliveryRouter } from "./modules/attachments/attachments.routes.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { requireTrustedOrigin } from "./middleware/trusted-origin.js";
import { publicApprovalRoutes } from "./modules/approvals/approvals.routes.js";
import authRoutes from "./modules/auth/auth.routes.js";
import { agentMcpRoutes } from "./modules/agents/agent-mcp.routes.js";
import { ciDeploymentRoutes } from "./modules/deployments/ci-deployments.routes.js";
import guestRoutes from "./modules/guest/guest.routes.js";
import { notificationSettingsRoutes } from "./modules/notifications/notification-settings.routes.js";
import { invitationLinkRoutes, organizationInvitationRoutes } from "./modules/invitations/invitations.routes.js";
import organizationRoutes from "./modules/organizations/organizations.routes.js";
import widgetRoutes from "./modules/widget/widget.routes.js";

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", env.TRUST_PROXY);

app.use(helmet());

app.use("/mcp", agentMcpRoutes);
app.use("/api/v1/deployments", ciDeploymentRoutes);
app.use(/^\/api\/v1\/organizations\/[^/]+\/projects\/[^/]+\/environments\/[^/]+\/deploy-tokens(?=\/|$)/i, (_req, res, next) => {
  res.locals.sensitiveDeployToken = true;
  res.set("Cache-Control", "no-store");
  next();
});
app.use(/^\/api\/v1\/organizations\/[^/]+\/projects\/[^/]+\/agent-tokens(?:\/|$)/i, (_req, res, next) => {
  res.locals.sensitiveAgent = true;
  res.set("Cache-Control", "no-store");
  next();
});

// Apply before the shared parsers and auth so errors get the same privacy headers.
app.use(["/api/v1/approvals", /^\/api\/v1\/organizations\/[^/]+\/(?:approval-count\/?$|projects\/[^/]+\/(?:approval-requests(?=\/|$)|environments\/[^/]+\/readiness\/?$))/i],
  (_req, res, next) => {
    res.locals.sensitiveApproval = true;
    res.set("Cache-Control", "no-store");
    next();
  });

// Feedback widget endpoints run inside third-party staging websites.
// They use Bearer token capability auth (no cookies) and staging-environment origin enforcement.
app.use("/api/v1/widget", widgetRoutes);

app.use(
  cors({
    origin: env.WEB_ORIGIN,
    credentials: true,
  })
);

app.use("/api/v1/attachment-files", cookieParser(), deliveryRouter);
app.use(requireTrustedOrigin);
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// Health check
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Pinforth API is running",
  });
});

app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/account/notification-settings", notificationSettingsRoutes);
app.use("/api/v1/approvals", publicApprovalRoutes);
app.use("/api/v1/guest", guestRoutes);
// Before the organizations router, whose own requireAuth would otherwise run first.
app.use("/api/v1/organizations/:orgId/invitations", organizationInvitationRoutes);
app.use("/api/v1/organizations", organizationRoutes);
app.use("/api/v1/invitations", invitationLinkRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
