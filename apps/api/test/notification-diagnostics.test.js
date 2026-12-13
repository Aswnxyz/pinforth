import { afterAll, afterEach, expect, it, vi } from "vitest";
import { Prisma } from "../src/generated/prisma/index.js";
import { formatEmailDate } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { safeErrorTag } from "../src/lib/safe-error-tag.js";
import { notificationQueue } from "../src/modules/notifications/notifications.service.js";

const privateMessage = "To: client@example.com\nReview https://example.com/#token=pf_ap_secret\nPrivate email body";
const databaseError = () => new Prisma.PrismaClientKnownRequestError(privateMessage, {
  code: "P1001", clientVersion: "test", meta: { privateMessage },
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

it("logs only the Prisma error name and code when a dispatch fails", async () => {
  vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(databaseError());
  const log = vi.spyOn(console, "error").mockImplementation(() => {});

  await notificationQueue.dispatchAfterCommit({ kind: "GUEST_REPLY" });

  expect(log.mock.calls).toEqual([["Notification dispatcher failed: PrismaClientKnownRequestError:P1001"]]);
});

it("logs only the error name and code when the scheduled sweep fails", async () => {
  vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(
    Object.assign(new Error(privateMessage), { code: "ECONNREFUSED" }),
  );
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const previousExitCode = process.exitCode;
  try {
    await import("../src/scripts/send-notifications.js");
    expect(process.exitCode).toBe(1);
    expect(log.mock.calls).toEqual([["Notification sweep failed: Error:ECONNREFUSED"]]);
  } finally {
    process.exitCode = previousExitCode;
  }
});

it("accepts Prisma initialization codes and rejects arbitrary names, codes and accessors", () => {
  const initializationError = new Prisma.PrismaClientInitializationError(privateMessage, "test", "P1000");
  expect(safeErrorTag(initializationError)).toBe("PrismaClientInitializationError:P1000");
  expect(safeErrorTag({ name: privateMessage, code: "P1001\n", errorCode: privateMessage })).toBe("UnknownError");
  expect(safeErrorTag({ name: "PrivateEmailBody", code: "CLIENT_SECRET" })).toBe("UnknownError");
  expect(safeErrorTag({ name: "x".repeat(500), code: "P" + "1".repeat(500) })).toBe("UnknownError");
  const getter = vi.fn(() => { throw new Error(privateMessage); });
  expect(safeErrorTag(Object.defineProperty({}, "code", { get: getter }))).toBe("UnknownError");
  expect(getter).not.toHaveBeenCalled();
  expect(safeErrorTag(privateMessage)).toBe("UnknownError");
});

it("formats UTC email dates and handles invalid input", () => {
  expect(formatEmailDate("2026-12-17T12:30:00+05:30")).toBe("17 Dec 2026, 07:00 UTC");
  expect(formatEmailDate(new Date("2026-12-17T00:00:00Z"))).toBe("17 Dec 2026, 00:00 UTC");
  expect(formatEmailDate("2026-12-17T07:00:00")).toBe("Unknown date");
  expect(formatEmailDate(new Date(NaN))).toBe("Unknown date");
  expect(formatEmailDate(privateMessage)).toBe("Unknown date");
});
