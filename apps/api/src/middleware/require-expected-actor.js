import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { getAuth } from "./require-auth.js";

const expectedActorHeader = "X-Pinforth-Expected-Actor";
const actorIdSchema = z.uuid();

export function requireExpectedActor(req, _res, next) {
  const expected = actorIdSchema.safeParse(req.get(expectedActorHeader));
  if (!expected.success) {
    throw new AppError(400, "VALIDATION_ERROR", "Expected a user UUID in X-Pinforth-Expected-Actor", [
      { path: expectedActorHeader, message: "A user UUID is required" },
    ]);
  }
  if (expected.data.toLowerCase() !== getAuth(req).userId) {
    throw new AppError(409, "AUTH_ACTOR_MISMATCH", "The signed-in account changed. Check your account and try again.");
  }
  next();
}
