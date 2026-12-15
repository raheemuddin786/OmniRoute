-- Reversible Migration Script (DO NOT RUN DESTRUCTIVE STATEMENTS AUTOMATICALLY)
-- Purpose: Disable 100%-failing `cline` connections (714/714 connection-test failures in call_logs)
-- while preserving all rows for instant rollback.

-- UP:
-- UPDATE provider_connections
-- SET is_active = 0
-- WHERE provider = 'cline' AND is_active = 1;

-- DOWN (Rollback):
-- UPDATE provider_connections
-- SET is_active = 1
-- WHERE provider = 'cline' AND is_active = 0;
