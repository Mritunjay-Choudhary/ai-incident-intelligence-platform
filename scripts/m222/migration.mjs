import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(new URL("../../apps/incident-ingestion/package.json", import.meta.url));
const { Client } = require("pg");
const pending = "20261221180000_harden_pipeline_recovery";

export async function verifyRecoveryUpgrade({ exec, app, db }) {
  const target = new URL(db);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/m222_reliability");
  const admin = new Client({ connectionString: target.href });
  await admin.connect();
  try {
    const { rows } = await admin.query("SELECT current_database() AS db");
    assert.deepEqual(rows, [{ db: "m222_reliability" }]);
    await admin.query("CREATE DATABASE m222_upgrade");
  } finally {
    await admin.end();
  }

  target.pathname = "/m222_upgrade";
  const environment = { ...process.env, DATABASE_URL: target.href, DIRECT_URL: target.href };
  const prisma = (...args) => exec(process.execPath, ["node_modules/prisma/build/index.js", ...args], { cwd: app, env: environment });
  const scratch = await mkdtemp(join(tmpdir(), "m222-prisma-"));
  const client = new Client({ connectionString: target.href });
  try {
    const source = join(app, "prisma", "migrations");
    const directories = (await readdir(source, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    assert.ok(directories.includes(pending));
    for (const name of directories.filter(name => name < pending)) {
      await cp(join(source, name), join(scratch, name), { recursive: true });
    }
    await cp(join(source, "migration_lock.toml"), join(scratch, "migration_lock.toml"));
    const baselineConfig = join(scratch, "prisma.config.mjs");
    const schema = join(app, "prisma", "schema.prisma");
    await writeFile(baselineConfig, `export default {
      schema: ${JSON.stringify(schema)},
      migrations: { path: ${JSON.stringify(scratch)} },
      datasource: { url: process.env.DIRECT_URL }
    };\n`);
    await client.connect();
    const { rows } = await client.query("SELECT current_database() AS db");
    assert.deepEqual(rows, [{ db: "m222_upgrade" }]);
    await prisma("migrate", "deploy", "--config", baselineConfig);
    await client.query(await readFile(new URL("./migration-fixture.sql", import.meta.url), "utf8"));

    const recoveryOutboxFields = ["collectionAttempts", "collectionRepairAttempts", "collectionClaimToken", "collectionLeaseExpiresAt"];
    const recoveryStageFields = ["failureCount", "recoveredAt", "rcaRequestHash"];
    const readRecords = async (excludedOutbox = [], excludedStage = []) => (await client.query(`
      SELECT 'context' AS kind, to_jsonb(context) AS record FROM "IncidentContext" context
      UNION ALL
      SELECT 'incident', to_jsonb(incident) FROM "Incident" incident
      UNION ALL
      SELECT 'outbox', to_jsonb(outbox) - $1::text[] FROM "Outbox" outbox
      UNION ALL
      SELECT 'stage', to_jsonb(stage) - $2::text[] FROM "IncidentPipelineStage" stage
      ORDER BY kind, record
    `, [excludedOutbox, excludedStage])).rows;
    const unchanged = await readRecords();
    assert.equal(unchanged.length, 7);

    // Hold the lock needed by the second ALTER TABLE and verify the first
    // statement cannot leave a partially upgraded schema on failure.
    await client.query("ALTER DATABASE m222_upgrade SET lock_timeout TO '2s'");
    await client.query('BEGIN; LOCK TABLE "IncidentPipelineStage" IN ACCESS SHARE MODE');
    try {
      // Prisma 7 can report the follow-up migration-history write failing in
      // the aborted transaction instead of PostgreSQL's original lock timeout.
      await assert.rejects(() => prisma("migrate", "deploy"), error =>
        /55P03|lock timeout|current transaction is aborted/i.test(error.stderr ?? ""));
    } finally {
      await client.query("ROLLBACK");
      await client.query("ALTER DATABASE m222_upgrade RESET lock_timeout");
    }
    assert.deepEqual(await readRecords(), unchanged);
    await prisma("migrate", "resolve", "--rolled-back", pending);

    const upgrade = await prisma("migrate", "deploy");
    assert.match(upgrade.stdout, new RegExp(`Applying migration .${pending}.`));
    assert.deepEqual(await readRecords(recoveryOutboxFields, recoveryStageFields), unchanged);
    const { rows: defaults } = await client.query(`
      SELECT
        (SELECT count(*)::int FROM "Outbox" WHERE "collectionAttempts" = 0 AND "collectionRepairAttempts" = 0
          AND "collectionClaimToken" IS NULL AND "collectionLeaseExpiresAt" IS NULL) AS outbox,
        (SELECT count(*)::int FROM "IncidentPipelineStage" WHERE "failureCount" = 0 AND "recoveredAt" IS NULL
          AND "rcaRequestHash" IS NULL) AS stages
    `);
    assert.deepEqual(defaults, [{ outbox: 2, stages: 3 }]);
    await prisma("migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--exit-code");
  } finally {
    await client.end();
    await rm(scratch, { recursive: true, force: true });
  }
}
