import "dotenv/config";

import { PrismaClient } from "../../dist/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});

export const prisma = new PrismaClient({
  adapter,
});

export async function connectDatabase() {
  await prisma.$connect();

  console.log("PostgreSQL connected successfully");
}

export async function disconnectDatabase() {
  await prisma.$disconnect();

  console.log("PostgreSQL disconnected");
}
