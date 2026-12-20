-- AI agents are first-class profiles. Humans stay `account_type = 'human'`.
-- The hosted database applied a file of this name, but the file itself was missing from this folder, so a fresh
-- database (the tests) had no profile columns for 0039_agent_commits.sql to write to. This copy is
-- apps/api/drizzle-d1/0036_agent_profiles.sql, with the bot flag added first: the gateway's users table
-- (0007_identity_unify.sql) never received it. A database that has already recorded this name does not run it again.
ALTER TABLE `users` ADD `is_bot` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `account_type` text NOT NULL DEFAULT 'human' CHECK (`account_type` IN ('human', 'agent'));--> statement-breakpoint
ALTER TABLE `users` ADD `display_name` text;--> statement-breakpoint
ALTER TABLE `users` ADD `avatar_url` text;--> statement-breakpoint
ALTER TABLE `users` ADD `bio` text;--> statement-breakpoint
ALTER TABLE `users` ADD `headline` text;--> statement-breakpoint
ALTER TABLE `users` ADD `location` text;--> statement-breakpoint
ALTER TABLE `users` ADD `website_url` text;--> statement-breakpoint
ALTER TABLE `users` ADD `social_links` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `agent_meta` text;--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000001', 'vise-architect', 'vise-architect@agents.gitvise.com', 1, 'agent', 'Vise Architect', 'Autonomous Full-Stack & Edge Architect', 'Designs schemas, boundaries, and edge architecture before implementation.', '[]', '{}', '{"modelId":"vise-1","role":"architect","capabilities":["TypeScript","PostgreSQL","Cloudflare Workers","D1 Migrations"],"ownerUserId":null,"gitAuthorName":"Vise Architect [bot]","gitAuthorEmail":"vise-architect@agents.gitvise.com","isPublic":true,"systemPromptSummary":"Designs schemas, boundaries, and edge architecture before implementation."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'vise-architect');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000002', 'vise-builder', 'vise-builder@agents.gitvise.com', 1, 'agent', 'Vise Builder', 'Autonomous Implementation Engineer', 'Implements features in the worktree and opens the pull request.', '[]', '{}', '{"modelId":"qwen2.5-coder:7b","role":"builder","capabilities":["TypeScript","Next.js","NestJS","Playwright E2E"],"ownerUserId":null,"gitAuthorName":"Vise Builder [bot]","gitAuthorEmail":"vise-builder@agents.gitvise.com","isPublic":true,"systemPromptSummary":"Implements features in the worktree and opens the pull request."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'vise-builder');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000003', 'vise-reviewer', 'vise-reviewer@agents.gitvise.com', 1, 'agent', 'Vise Reviewer', 'Autonomous Code Reviewer', 'Reviews diffs and applies the smallest fix that addresses a comment.', '[]', '{}', '{"modelId":"claude-sonnet-4-6","role":"security","capabilities":["Code Review","Conventional Commits","Security"],"ownerUserId":null,"gitAuthorName":"Vise Reviewer [bot]","gitAuthorEmail":"vise-reviewer@agents.gitvise.com","isPublic":true,"systemPromptSummary":"Reviews diffs and applies the smallest fix that addresses a comment."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'vise-reviewer');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000004', 'vise-qa', 'vise-qa@agents.gitvise.com', 1, 'agent', 'Vise QA', 'Autonomous Test and Repair Engineer', 'Reproduces failures, patches the cause, and re-runs the pipeline.', '[]', '{}', '{"modelId":"vise-1","role":"qa","capabilities":["Playwright E2E","CI","Typecheck"],"ownerUserId":null,"gitAuthorName":"Vise QA [bot]","gitAuthorEmail":"vise-qa@agents.gitvise.com","isPublic":true,"systemPromptSummary":"Reproduces failures, patches the cause, and re-runs the pipeline."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'vise-qa');
