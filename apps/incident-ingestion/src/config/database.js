import "dotenv/config";

import dns from "node:dns";
import net from "node:net";
import { PrismaClient } from "../../dist/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

const { Pool } = pg;

// The Docker route supports direct IPv4 connections, but Node's default
// autoSelectFamily behavior fails for pg's multi-address attempts here. Resolve
// one IPv4 address and connect by the configured hostname; TLS verification
// therefore continues to use the Neon hostname.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 10);
if (!Number.isSafeInteger(poolMax) || poolMax < 1 || poolMax > 20) {
  throw new RangeError("Invalid DATABASE_POOL_MAX");
}

export const databasePool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: poolMax,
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
