-- Run with psql ON_ERROR_STOP in a new, independent Neon project's empty signal_demo database.
BEGIN;

DO $$
BEGIN
  IF current_database() <> 'signal_demo' OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  ) THEN
    RAISE EXCEPTION 'The demo requires an empty signal_demo database in a separate project';
  END IF;
END $$;

-- SQL creation keeps this role out of Neon's managed administrative role.
CREATE ROLE signal_demo_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
REVOKE CONNECT, TEMPORARY, CREATE ON DATABASE signal_demo FROM PUBLIC;
GRANT CONNECT ON DATABASE signal_demo TO signal_demo_reader;
ALTER ROLE signal_demo_reader IN DATABASE signal_demo SET default_transaction_read_only TO on;
ALTER ROLE signal_demo_reader IN DATABASE signal_demo SET search_path TO pg_catalog;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA signal_demo;
CREATE TABLE signal_demo.dataset (
  version integer PRIMARY KEY CHECK (version = 1)
);
CREATE TABLE signal_demo.incident (
  id uuid PRIMARY KEY,
  title varchar(120) NOT NULL,
  service varchar(64) NOT NULL,
  severity varchar(12) NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  status varchar(16) NOT NULL CHECK (status IN ('OPEN', 'FIRING', 'ACKNOWLEDGED', 'RESOLVED', 'CLOSED')),
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  resolved_at timestamptz,
  collection_status varchar(8) NOT NULL CHECK (collection_status IN ('COMPLETE', 'PARTIAL')),
  assessment varchar(500) NOT NULL
);
CREATE TABLE signal_demo.alert (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES signal_demo.incident,
  alert_name varchar(80) NOT NULL,
  status varchar(8) NOT NULL CHECK (status IN ('firing', 'resolved')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz
);
CREATE TABLE signal_demo.timeline (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES signal_demo.incident,
  at timestamptz NOT NULL,
  type varchar(12) NOT NULL CHECK (type IN ('ALERT', 'CONTEXT', 'ANALYSIS', 'RCA', 'PLAN', 'INCIDENT')),
  description varchar(240) NOT NULL
);
CREATE TABLE signal_demo.observation (
  incident_id uuid NOT NULL REFERENCES signal_demo.incident,
  rank smallint NOT NULL CHECK (rank BETWEEN 1 AND 6),
  source varchar(7) NOT NULL CHECK (source IN ('metrics', 'logs', 'traces')),
  summary varchar(240) NOT NULL,
  PRIMARY KEY (incident_id, rank)
);
CREATE TABLE signal_demo.recommendation (
  incident_id uuid NOT NULL REFERENCES signal_demo.incident,
  rank smallint NOT NULL CHECK (rank BETWEEN 1 AND 4),
  action varchar(100) NOT NULL,
  rationale varchar(240) NOT NULL,
  PRIMARY KEY (incident_id, rank)
);

ALTER DEFAULT PRIVILEGES IN SCHEMA signal_demo REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT USAGE ON SCHEMA signal_demo TO signal_demo_reader;
GRANT SELECT ON signal_demo.dataset, signal_demo.incident, signal_demo.alert, signal_demo.timeline,
  signal_demo.observation, signal_demo.recommendation TO signal_demo_reader;

-- Independently authored portfolio examples. No production or local operational exports.
INSERT INTO signal_demo.dataset VALUES (1);
INSERT INTO signal_demo.incident VALUES
  ('10000000-0000-4000-8000-000000000001', 'Checkout errors during a simulator exercise', 'payment-service',
    'CRITICAL', 'RESOLVED', '2026-11-12 08:00Z', '2026-11-12 08:18Z', '2026-11-12 08:17Z', 'COMPLETE',
    'The error spike and reconstructed payment spans align with a simulated failing authorization branch. The example shows recovery after the exercise ended.'),
  ('10000000-0000-4000-8000-000000000002', 'Slow payment authorization', 'payment-service',
    'HIGH', 'ACKNOWLEDGED', '2026-11-15 12:10Z', '2026-11-15 12:16Z', NULL, 'COMPLETE',
    'A latency increase is concentrated in the authorization step. Traffic volume is stable and errors did not materially increase.'),
  ('10000000-0000-4000-8000-000000000003', 'Intermittent checkout failures', 'payment-service',
    'MEDIUM', 'OPEN', '2026-11-16 14:15Z', '2026-11-16 14:22Z', NULL, 'PARTIAL',
    'Metrics and log summaries establish an intermittent failure window. Missing traces leave the underlying cause uncertain.');

INSERT INTO signal_demo.alert VALUES
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
    'PaymentHighErrorRate', 'resolved', '2026-11-12 08:00Z', '2026-11-12 08:17Z'),
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002',
    'PaymentHighLatency', 'firing', '2026-11-15 12:10Z', NULL),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
    'PaymentHighErrorRate', 'firing', '2026-11-16 14:15Z', NULL);

INSERT INTO signal_demo.timeline VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
    '2026-11-12 08:00Z', 'ALERT', 'Payment errors crossed the exercise threshold.'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
    '2026-11-12 08:01Z', 'CONTEXT', 'The example captured metrics, logs and traces.'),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
    '2026-11-12 08:03Z', 'PLAN', 'The recommendation was recorded for review.'),
  ('30000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001',
    '2026-11-12 08:17Z', 'INCIDENT', 'The observed error rate returned below threshold.'),
  ('30000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000002',
    '2026-11-15 12:15Z', 'RCA', 'The authorization step accounted for most of the added latency.'),
  ('30000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000003',
    '2026-11-16 14:22Z', 'CONTEXT', 'The example kept the successful sources after traces were unavailable.');

INSERT INTO signal_demo.observation VALUES
  ('10000000-0000-4000-8000-000000000001', 1, 'metrics', 'The error rate reached 1.4 responses per second and fell below threshold after the exercise.'),
  ('10000000-0000-4000-8000-000000000001', 2, 'logs', 'Simulated authorization failures clustered within the alert window.'),
  ('10000000-0000-4000-8000-000000000001', 3, 'traces', 'Example payment traces mark authorization as the failing step.'),
  ('10000000-0000-4000-8000-000000000002', 1, 'metrics', 'Payment p95 rose from 220 milliseconds to 1.8 seconds.'),
  ('10000000-0000-4000-8000-000000000002', 2, 'traces', 'The authorization span accounts for most of the added request duration.'),
  ('10000000-0000-4000-8000-000000000003', 1, 'metrics', 'The example shows two short bursts of payment errors.'),
  ('10000000-0000-4000-8000-000000000003', 2, 'logs', 'Grouped errors overlap both bursts in the same payment route.');

INSERT INTO signal_demo.recommendation VALUES
  ('10000000-0000-4000-8000-000000000001', 1, 'Review the simulated error flag',
    'The grouped faults align with the alert. The example records a human review before any operational change.'),
  ('10000000-0000-4000-8000-000000000001', 2, 'Check recovery against payment traffic',
    'Compare the error rate across full windows with enough traffic to support the result.'),
  ('10000000-0000-4000-8000-000000000002', 1, 'Compare authorization latency before and after the alert',
    'The slow span aligns with the p95 increase while the example error rate stays stable.'),
  ('10000000-0000-4000-8000-000000000003', 1, 'Collect another trace sample',
    'Partial evidence supports continued investigation. Establish the failing step before choosing a corrective action.');

COMMIT;
