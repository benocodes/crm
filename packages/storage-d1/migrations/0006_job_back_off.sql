-- [[CORE919]] D17 ([[CORE929]]): the back-off of a failing job. `failures` counts consecutive failed runs and `retry_at` is when the job may be claimed
-- again; the claim skips a job whose `retry_at` is in the future, so younger jobs pass it. Machinery, as the lease and the last error: written without an
-- event, `updated_at` unmoved, and not a field of either record.

ALTER TABLE connection_purges ADD COLUMN failures INTEGER NOT NULL DEFAULT 0 CONSTRAINT connection_purges_failures_non_negative CHECK (failures >= 0);
ALTER TABLE connection_purges ADD COLUMN retry_at TEXT CONSTRAINT connection_purges_retry_at_timestamp CHECK (retry_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', retry_at) = retry_at, 0)));

ALTER TABLE erasures ADD COLUMN failures INTEGER NOT NULL DEFAULT 0 CONSTRAINT erasures_failures_non_negative CHECK (failures >= 0);
ALTER TABLE erasures ADD COLUMN retry_at TEXT CONSTRAINT erasures_retry_at_timestamp CHECK (retry_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', retry_at) = retry_at, 0)));
