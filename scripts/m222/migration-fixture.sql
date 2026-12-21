DO $$
BEGIN
    IF current_database() <> 'm222_upgrade' THEN
        RAISE EXCEPTION 'Expected the isolated recovery upgrade fixture database';
    END IF;
END $$;

INSERT INTO "Incident" ("id", "groupKey", "title", "service", "severity", "status", "updatedAt",
    "initialContextCollectionId", "pipelineEligible")
VALUES ('22222222-0000-4000-8000-000000000001', 'm222-upgrade', 'Synthetic legacy incident', 'payment-service',
    'HIGH', 'OPEN', '2026-01-01 00:10:00', '22222222-0000-4000-8000-000000000002', true);

INSERT INTO "IncidentContext" ("id", "collectionId", "incidentId", "capturedAt", "windowStart", "windowEnd",
    "status", "metricsStatus", "logsStatus", "tracesStatus", "metricsData", "updatedAt", "finalizedAt")
VALUES ('22222222-0000-4000-8000-000000000003', '22222222-0000-4000-8000-000000000002',
    '22222222-0000-4000-8000-000000000001', '2026-01-01 00:08:00', '2026-01-01 00:01:00',
    '2026-01-01 00:07:00', 'COMPLETE', 'SUCCESS', 'EMPTY', 'EMPTY', '{"synthetic":true}',
    '2026-01-01 00:08:00', '2026-01-01 00:08:00');

INSERT INTO "Outbox" ("id", "collectionId", "incidentId", "status", "attemptCount", "lastError",
    "lastAttemptAt", "dispatchedAt", "collectionFinalizedAt", "claimToken", "leaseExpiresAt")
VALUES
    ('22222222-0000-4000-8000-000000000004', '22222222-0000-4000-8000-000000000002',
     '22222222-0000-4000-8000-000000000001', 'DISPATCHED', 3, null, '2026-01-01 00:07:00',
     '2026-01-01 00:07:00', '2026-01-01 00:08:00', null, null),
    ('22222222-0000-4000-8000-000000000005', '22222222-0000-4000-8000-000000000006',
     '22222222-0000-4000-8000-000000000001', 'PENDING', 2, 'synthetic_dispatch_error',
     '2026-01-01 00:09:00', null, null, '22222222-0000-4000-8000-000000000007', '2026-01-01 00:10:00');

INSERT INTO "IncidentPipelineStage" ("id", "incidentId", "collectionId", "kind", "state", "inputId",
    "version", "resultId", "failureCode", "availableAt", "claimToken", "attempts", "updatedAt")
VALUES
    (repeat('1', 64), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002',
     'ANALYSIS', 'COMPLETED', '22222222-0000-4000-8000-000000000003', repeat('a', 64),
     '22222222-0000-4000-8000-000000000008', null, null, null, 1, '2026-01-01 00:08:00'),
    (repeat('2', 64), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002',
     'RCA', 'PROCESSING', '22222222-0000-4000-8000-000000000003', repeat('b', 64),
     null, null, '2026-01-01 00:10:00', '22222222-0000-4000-8000-000000000009', 2, '2026-01-01 00:09:00'),
    (repeat('3', 64), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002',
     'RECOMMENDATION', 'FAILED', '22222222-0000-4000-8000-000000000003', repeat('c', 64),
     null, 'synthetic_old_stage_failure', null, null, 4, '2026-01-01 00:10:00');
