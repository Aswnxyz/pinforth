import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AppError } from "../../lib/errors.js";
import { limitAgentIp, limitAgentToken } from "./agent-rate-limit.js";
import { createAgentServer } from "./agent-mcp.server.js";
import { authenticateAgent, touchAgentToken } from "./agent-tokens.service.js";

export const agentMcpRoutes = express.Router();

function sendError(res, status, code) {
  return res.status(status).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: code } });
}

agentMcpRoutes.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.get("Origin") !== undefined) return sendError(res, 403, "ORIGIN_NOT_ALLOWED");
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return sendError(res, 405, "METHOD_NOT_ALLOWED");
  }
  next();
});

async function authorize(req, res, next) {
  await limitAgentIp(req.ip ?? req.socket.remoteAddress ?? "unknown");
  const token = await authenticateAgent(req.get("Authorization"));
  await limitAgentToken(token.id);
  await touchAgentToken(token.id);
  res.locals.agentToken = token;
  if (!req.is("application/json")) return sendError(res, 415, "JSON_REQUIRED");
  next();
}

agentMcpRoutes.post("/", authorize, express.json({ limit: 65_536, inflate: false }), async (req, res) => {
  if (Array.isArray(req.body)) return sendError(res, 400, "BATCH_NOT_SUPPORTED");
  const server = createAgentServer(res.locals.agentToken);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  let closing;
  const close = () => closing ??= server.close().catch(() => {});
  res.once("close", close);
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body ?? null);
  } finally {
    res.off("close", close);
    await close();
  }
});

agentMcpRoutes.use((_req, res) => sendError(res, 404, "NOT_FOUND"));

agentMcpRoutes.use((err, _req, res, _next) => {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof AppError && err.status === 401) {
    res.set("WWW-Authenticate", "Bearer");
    return sendError(res, 401, "UNAUTHORIZED");
  }
  if (err instanceof AppError && err.status === 429) return sendError(res, 429, "TOO_MANY_REQUESTS");
  if (err.type === "entity.too.large") return sendError(res, 413, "PAYLOAD_TOO_LARGE");
  if (err.type === "entity.parse.failed") return sendError(res, 400, "INVALID_BODY");
  if (err.type === "encoding.unsupported" || err.type === "charset.unsupported") return sendError(res, 415, "UNSUPPORTED_ENCODING");
  return sendError(res, 500, "INTERNAL_ERROR");
});
