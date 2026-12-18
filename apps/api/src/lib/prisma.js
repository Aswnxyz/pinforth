import { PrismaPg } from "@prisma/adapter-pg";
import { env } from "../config/env.js";
import { PrismaClient } from "../generated/prisma/index.js";

const adapter = new PrismaPg({
  connectionString: env.DATABASE_URL,
});

export const prisma = new PrismaClient({
  adapter,
});

export async function getPrismaDatabaseIdentity() {
  const [identity] = await prisma.$queryRaw`SELECT session_user::text AS role, current_database() AS database`;
  return identity;
}
