import { ZodError } from "zod";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";

export const notFoundHandler = (_req, res) => {
  res.status(404).json({
    success: false,
    code: "ROUTE_NOT_FOUND",
    message: "Route not found",
  });
};

// Errors thrown by express.json() carry a `type` from body-parser.
const isBodyParserError = (err) =>
  typeof err === "object" &&
  err !== null &&
  typeof err.type === "string" &&
  "status" in err;

export const errorHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(res.locals.sensitiveDeployToken ? new Error("Unexpected deploy token API error") : err);
    return;
  }

  if (err instanceof AppError) {
    res.status(err.status).json({
      success: false,
      code: err.code,
      message: err.message,
      ...(err.details === undefined ? {} : { details: err.details }),
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
      details: err.issues.map((issue) => ({
        path: issue.path.join("."),
        message: (res.locals.sensitiveApproval || res.locals.sensitiveWidgetReport || res.locals.sensitiveAgent || res.locals.sensitiveDeployToken) && issue.code === "unrecognized_keys"
          ? "Unexpected input fields"
          : issue.message,
      })),
    });
    return;
  }

  if (isBodyParserError(err)) {
    const tooLarge = err.type === "entity.too.large";

    res.status(tooLarge ? 413 : 400).json({
      success: false,
      code: tooLarge ? "PAYLOAD_TOO_LARGE" : "INVALID_BODY",
      message: tooLarge ? "Request body is too large" : "Request body is not valid JSON",
    });
    return;
  }

  if (res.locals.sensitiveDeployToken) {
    console.error("Unexpected deploy token API error");
  } else if (env.NODE_ENV !== "test") {
    if (res.locals.sensitiveApproval) console.error("Unexpected approval API error");
    else if (res.locals.sensitiveWidgetReport) console.error("Unexpected widget report API error");
    else if (res.locals.sensitiveAgent) console.error("Unexpected agent token API error");
    else console.error(err);
  }

  // Never leak internals to the client.
  res.status(500).json({
    success: false,
    code: "INTERNAL_ERROR",
    message: "Something went wrong",
  });
};
