import "dotenv/config";

import { PrismaClient } from "../../dist/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

const { Pool } = pg;

export const databasePool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 10_000,
  keepAlive: true,
});

export const transactionOptions = {
  maxWait: 15_000,
  timeout: 30_000,
};

const reportPoolError = (error) => {
  console.error("PostgreSQL pool connection error", {
    code: error.code ?? "unknown",
  });
};

const adapter = new PrismaPg(databasePool, {
  disposeExternalPool: false,
  onPoolError: reportPoolError,
  onConnectionError: reportPoolError,
});

export const prisma = new PrismaClient({
  adapter,
  transactionOptions,
});

export async function connectDatabase() {
  await prisma.$connect();

  console.log("PostgreSQL connected successfully");
}

let disconnectPromise;

export function disconnectDatabase() {
  disconnectPromise ??= (async () => {
    await prisma.$disconnect();
    await databasePool.end();
    console.log("PostgreSQL disconnected");
  })();

  return disconnectPromise;
}
