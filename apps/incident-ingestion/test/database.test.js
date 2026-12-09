import assert from "node:assert/strict";
import { test } from "node:test";

const { databasePool, disconnectDatabase, transactionOptions } = await import(
  "../src/config/database.js"
);

test("database pool and interactive transaction budgets are explicit", () => {
  assert.equal(databasePool.options.max, 10);
  assert.equal(databasePool.options.connectionTimeoutMillis, 10_000);
  assert.equal(databasePool.options.idleTimeoutMillis, 10_000);
  assert.equal(databasePool.options.keepAlive, true);
  assert.deepEqual(transactionOptions, { maxWait: 15_000, timeout: 30_000 });
});

test("graceful database disconnect closes the shared pool", async () => {
  await disconnectDatabase();
  assert.equal(databasePool.ended, true);
});
