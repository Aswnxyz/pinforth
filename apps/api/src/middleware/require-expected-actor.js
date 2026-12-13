import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { getAuth } from "./require-auth.js";

const expectedActorHeader = "X-Pinforth-Expected-Actor";
const actorIdSchema = z.uuid();

export function assertExpectedActor(expectedActorId, actorId) {
  const expected = actorIdSchema.safeParse(expectedActorId);
  if (!expected.success) {
    throw new AppError(400, "VALIDATION_ERROR", "Expected a user UUID in X-Pinforth-Expected-Actor", [
      { path: expectedActorHeader, message: "A user UUID is required" },
    ]);
  }
  if (expected.data.toLowerCase() !== actorId) {
    throw new AppError(409, "AUTH_ACTOR_MISMATCH", "The signed-in account changed. Check your account and try again.");
  }
}

export function requireExpectedActor(req, _res, next) {
  assertExpectedActor(req.get(expectedActorHeader), getAuth(req).userId);
  next();
}
