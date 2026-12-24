-- When a session was made by a real sign-in (passkey, email code, GitHub or single sign-on), in seconds. Empty for one
-- made otherwise, and for every older one. Deleting an account asks for a recent one. Additive.
ALTER TABLE `sessions` ADD `authenticated_at` integer;
