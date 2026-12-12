import assert from "node:assert/strict";
import dns from "node:dns";
import net from "node:net";
import { readFile } from "node:fs/promises";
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

test("database connections prefer IPv4 DNS results without replacing the hostname", () => {
  assert.equal(dns.getDefaultResultOrder(), "ipv4first");
  assert.equal(net.getDefaultAutoSelectFamily(), false);
  assert.equal(databasePool.options.connectionString, process.env.DATABASE_URL);
});

test("API and worker Node entrypoints set address selection before module loading", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const script of [packageJson.scripts.start, packageJson.scripts.dev, packageJson.scripts.worker]) {
    assert.match(script, /--dns-result-order=ipv4first/);
    assert.match(script, /--no-network-family-autoselection/);
  }
});

test("graceful database disconnect closes the shared pool", async () => {
  await disconnectDatabase();
  assert.equal(databasePool.ended, true);
});
