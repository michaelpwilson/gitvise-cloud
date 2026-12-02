ALTER TABLE organizations ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0 CHECK (is_personal IN (0, 1));
ALTER TABLE organizations ADD COLUMN plan TEXT NOT NULL DEFAULT 'business' CHECK (plan IN ('pro', 'business', 'enterprise'));
ALTER TABLE organizations ADD COLUMN max_members INTEGER NOT NULL DEFAULT 25 CHECK (max_members >= 1);
ALTER TABLE organizations ADD COLUMN stripe_subscription_id TEXT;
ALTER TABLE organizations ADD COLUMN subscription_status TEXT;

-- Accounts that have not paid for a shared plan become the owner's personal Pro workspace.
UPDATE organizations
   SET is_personal = 1, plan = 'pro', max_members = 1, tier = 'pro'
 WHERE tier = 'none';
