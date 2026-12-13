import { prisma } from "../lib/prisma.js";
import { safeErrorTag } from "../lib/safe-error-tag.js";
import { notificationQueue } from "../modules/notifications/notifications.service.js";

try {
  const result = await notificationQueue.sweep();
  console.log(JSON.stringify(result));
  if (result.failed) process.exitCode = 1;
} catch (error) {
  console.error(`Notification sweep failed: ${safeErrorTag(error)}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
