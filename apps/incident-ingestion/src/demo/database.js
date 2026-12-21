export async function verifyDemoDatabase(pool) {
  const { rows: [row] } = await pool.query(`
    WITH allowed(name) AS (VALUES ('dataset'), ('incident'), ('alert'), ('timeline'), ('observation'), ('recommendation'))
    SELECT current_database() = 'signal_demo'
      AND current_user = 'signal_demo_reader'
      AND current_setting('default_transaction_read_only') = 'on'
      AND NOT has_database_privilege(current_database(), 'CREATE,TEMP')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_database WHERE datname = current_database() AND datdba = current_user::regrole
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname = current_user
          AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members member
        JOIN pg_catalog.pg_roles reader ON reader.oid = member.member
        WHERE reader.rolname = current_user
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_namespace n
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
          AND (n.nspowner = current_user::regrole OR has_schema_privilege(n.oid, 'CREATE') OR
            (n.nspname <> 'signal_demo' AND has_schema_privilege(n.oid, 'USAGE')))
      )
      AND NOT EXISTS (
        SELECT 1 FROM allowed WHERE NOT has_table_privilege('signal_demo.' || name, 'SELECT')
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'signal_demo' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (c.relowner = current_user::regrole OR
            has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')
            OR (c.relname NOT IN (SELECT name FROM allowed)
              AND has_any_column_privilege(c.oid, 'SELECT')))
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'signal_demo'
          AND (p.proowner = current_user::regrole OR has_function_privilege(p.oid, 'EXECUTE'))
      )
      AND (SELECT version = 1 FROM signal_demo.dataset) AS verified`);
  if (row?.verified !== true) throw new Error("The demonstration database failed verification");
}

const incidentColumns = `i.id, i.title, i.service, i.severity, i.status,
  i.started_at AS "startedAt", i.updated_at AS "updatedAt", i.resolved_at AS "resolvedAt",
  (SELECT count(*)::integer FROM signal_demo.alert WHERE incident_id = i.id) AS "alertCount"`;

const statusSet = ["OPEN", "FIRING", "ACKNOWLEDGED"];
export const severitySet = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
export const incidentStatus = [...statusSet, "RESOLVED", "CLOSED"];

const incidentSort = {
  startedAt: "i.started_at", updatedAt: "i.updated_at",
  severity: "array_position(ARRAY['LOW','MEDIUM','HIGH','CRITICAL'], i.severity::text)",
};
const orders = { asc: "ASC", desc: "DESC" };
export const listFilters = ["status", "severity", "service", "q", "sort", "order"];
export const listSorts = Object.keys(incidentSort);
export const listOrders = Object.keys(orders);

function scopedRecords(pool, id, page, table, columns, timestamp) {
  return records(pool, page, `FROM signal_demo.${table} i WHERE i.incident_id = $1::uuid`, [id],
    columns, `${timestamp} DESC, i.id DESC`);
}

async function records(pool, { page, limit }, from, values, columns, order) {
  const [{ rows: [count] }, { rows: items }] = await Promise.all([
    pool.query(`SELECT count(*)::integer AS total ${from}`, values),
    pool.query(`SELECT ${columns} ${from} ORDER BY ${order}
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, (page - 1) * limit]),
  ]);
  return { total: count.total, page, limit, items };
}

export function demoData(pool) {
  return {
    async overview() {
      const [{ rows: [summary] }, { rows: activity }, { rows: recent }] = await Promise.all([
        pool.query(`SELECT count(*)::integer AS total,
          count(*) FILTER (WHERE status = ANY($1))::integer AS active,
          count(*) FILTER (WHERE status = ANY($1) AND severity = 'CRITICAL')::integer AS "criticalActive",
          count(*) FILTER (WHERE status = 'RESOLVED')::integer AS resolved FROM signal_demo.incident`, [statusSet]),
        pool.query(`WITH anchor AS (
            SELECT max(updated_at AT TIME ZONE 'UTC')::date AS newest FROM signal_demo.incident
          ), days AS (
            SELECT generate_series(newest - 13, newest, '1 day'::interval)::date AS day FROM anchor
          ), events AS (
            SELECT (started_at AT TIME ZONE 'UTC')::date AS day, 1 AS started, 0 AS resolved FROM signal_demo.incident
            UNION ALL
            SELECT (resolved_at AT TIME ZONE 'UTC')::date, 0, 1 FROM signal_demo.incident WHERE resolved_at IS NOT NULL
          )
          SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
            coalesce(sum(started), 0)::integer AS started, coalesce(sum(resolved), 0)::integer AS resolved
          FROM days LEFT JOIN events USING (day) GROUP BY days.day ORDER BY days.day`),
        pool.query(`SELECT ${incidentColumns} FROM signal_demo.incident i ORDER BY i.updated_at DESC, i.id DESC LIMIT 6`),
      ]);
      return { ...summary, activity, recent };
    },
    incidents(page, { status, severity, service, q, sort = "startedAt", order = "desc" }) {
      const from = `FROM signal_demo.incident i WHERE ($1::text IS NULL OR i.status = $1)
        AND ($2::text IS NULL OR i.severity = $2) AND ($3::text IS NULL OR i.service = $3)
        AND ($4::text IS NULL OR strpos(lower(i.title), lower($4)) > 0
          OR strpos(lower(i.service), lower($4)) > 0 OR i.id::text = lower($4))`;
      const direction = orders[order];
      return records(pool, page, from, [status, severity, service, q?.trim()], incidentColumns,
        `${incidentSort[sort]} ${direction}, i.id ${direction}`);
    },
    async incident(id) {
      const { rows } = await pool.query(`SELECT ${incidentColumns} FROM signal_demo.incident i WHERE i.id = $1`, [id]);
      return rows[0];
    },
    alerts(id, page) {
      return scopedRecords(pool, id, page, "alert",
        'i.id, i.alert_name AS "alertName", i.status AS "currentStatus", i.starts_at AS "startsAt", i.ends_at AS "endsAt"',
        "i.starts_at");
    },
    timeline(id, page) {
      return scopedRecords(pool, id, page, "timeline", "i.id, i.at, i.type, i.description", "i.at");
    },
    async evidence(id) {
      const { rows: [assessment] } = await pool.query(`SELECT collection_status AS "collectionStatus", assessment
        FROM signal_demo.incident WHERE id = $1`, [id]);
      if (!assessment) return undefined;
      const [{ rows: observations }, { rows: recommendations }] = await Promise.all([
        pool.query(`SELECT source, summary FROM signal_demo.observation WHERE incident_id = $1 ORDER BY rank LIMIT 6`, [id]),
        pool.query(`SELECT action, rationale FROM signal_demo.recommendation WHERE incident_id = $1 ORDER BY rank LIMIT 4`, [id]),
      ]);
      return { ...assessment, observations, recommendations };
    },
  };
}
