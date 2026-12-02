-- SQLite cannot change a column CHECK in place. `organizations` is rebuilt so `plan` can be `free`,
-- and the personal-workspace check allows Free or Pro with a single member. Child rows keep their
-- parent ids; defer_foreign_keys holds those checks until the rebuilt rows are inserted.
--
-- `workspace_usage` is the monthly meter (AI tokens, Swarm builds, preview minutes), keyed by the
-- UTC month start in milliseconds.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE organizations_backup AS
  SELECT id, name, slug, tier, seats, stripe_customer_id, saml_sso_enabled, b4_audit_log_enabled, hard_cap_enabled,
         monthly_credits_remaining_pence, topup_credits_remaining_pence, created_at, updated_at,
         is_personal, plan, max_members, stripe_subscription_id, subscription_status
  FROM organizations;

DROP TABLE organizations;

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT,
  tier TEXT NOT NULL DEFAULT 'none' CHECK (tier IN ('none', 'pro', 'business', 'enterprise')),
  seats INTEGER NOT NULL DEFAULT 1 CHECK (seats >= 1),
  stripe_customer_id TEXT UNIQUE,
  saml_sso_enabled INTEGER NOT NULL DEFAULT 0 CHECK (saml_sso_enabled IN (0, 1)),
  b4_audit_log_enabled INTEGER NOT NULL DEFAULT 0 CHECK (b4_audit_log_enabled IN (0, 1)),
  hard_cap_enabled INTEGER NOT NULL DEFAULT 1 CHECK (hard_cap_enabled IN (0, 1)),
  monthly_credits_remaining_pence INTEGER NOT NULL DEFAULT 0,
  topup_credits_remaining_pence INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)),
  is_personal INTEGER NOT NULL DEFAULT 0 CHECK (is_personal IN (0, 1)),
  plan TEXT NOT NULL DEFAULT 'business' CHECK (plan IN ('free', 'pro', 'business', 'enterprise')),
  max_members INTEGER NOT NULL DEFAULT 25 CHECK (max_members >= 1),
  stripe_subscription_id TEXT,
  subscription_status TEXT,
  trial_ends_at INTEGER,
  current_period_end INTEGER,
  has_used_pro_trial INTEGER NOT NULL DEFAULT 0 CHECK (has_used_pro_trial IN (0, 1)),
  CHECK ((is_personal = 0) OR (plan IN ('free', 'pro') AND max_members = 1)),
  CHECK ((is_personal = 1) OR (plan IN ('business', 'enterprise')))
);

INSERT INTO organizations (
  id, name, slug, tier, seats, stripe_customer_id, saml_sso_enabled, b4_audit_log_enabled, hard_cap_enabled,
  monthly_credits_remaining_pence, topup_credits_remaining_pence, created_at, updated_at,
  is_personal, plan, max_members, stripe_subscription_id, subscription_status,
  trial_ends_at, current_period_end, has_used_pro_trial
)
SELECT
  id, name, slug, tier, seats, stripe_customer_id, saml_sso_enabled, b4_audit_log_enabled, hard_cap_enabled,
  monthly_credits_remaining_pence, topup_credits_remaining_pence, created_at, updated_at,
  is_personal, plan, max_members, stripe_subscription_id, subscription_status,
  NULL, NULL, 0
FROM organizations_backup;

DROP TABLE organizations_backup;

CREATE UNIQUE INDEX organizations_slug_lower_unique ON organizations (lower(slug));

CREATE TABLE workspace_usage (
  workspace_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  period_start INTEGER NOT NULL,
  ai_tokens_used INTEGER NOT NULL DEFAULT 0,
  swarm_builds_used INTEGER NOT NULL DEFAULT 0,
  preview_minutes_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, period_start)
);
