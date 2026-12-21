\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database() <> 'm221_pipeline' THEN
    RAISE EXCEPTION 'Expected the disposable acceptance database';
  END IF;
END $$;

INSERT INTO "Incident" ("id", "groupKey", "title", "service", "severity", "status", "startedAt", "updatedAt")
VALUES ('22110000-1000-4000-8000-000000000001', 'm221-historical', 'M221Historical',
        'payment-service', 'MEDIUM', 'OPEN', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day');
