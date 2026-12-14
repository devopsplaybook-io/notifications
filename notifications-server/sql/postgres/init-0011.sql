-- Login-code rotation grace lookup: common-utils 2.17.0 matches a poll/approve
-- against `codeHash = ? OR previousCodeHash = ?`, so the previousCodeHash branch
-- needs its own index. Additive and idempotent; existing databases only need
-- this statement and no data backfill.
CREATE INDEX IF NOT EXISTS "users_login_codes_previous_code_hash" ON "users_login_codes" ("previousCodeHash") WHERE "previousCodeHash" IS NOT NULL;
