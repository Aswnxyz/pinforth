import { cleanupAttachments } from "../modules/attachments/attachments.service.js";
import { prisma } from "../lib/prisma.js";
try {
  const result = await cleanupAttachments();
  console.log(JSON.stringify(result));
  if (result.failed) process.exitCode = 1;
} finally { await prisma.$disconnect(); }
