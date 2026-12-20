-- Commits the agents make, with the bot that authored each. A profile counts its commits from here, since a commit
-- is not a CI run. The five squad teammates get user rows, so each has a profile and its commits resolve by email.
CREATE TABLE `agent_commits` (
	`repository_id` text NOT NULL,
	`commit_sha` text NOT NULL,
	`branch` text,
	`author_username` text NOT NULL,
	`author_name` text NOT NULL,
	`author_email` text NOT NULL,
	`flow_id` text,
	`task_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`repository_id`, `commit_sha`),
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `agent_commits_author_username_created_at_idx` ON `agent_commits` (`author_username`,`created_at`);--> statement-breakpoint
-- Squad teammates. Identity matches libs/flow squadGitIdentity (roster name, [bot] suffix, bots.gitvise.com).
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000005', 'marcus', 'marcus@bots.gitvise.com', 1, 'agent', 'Marcus Vance', 'Engineering Manager & Scrum Master', 'Keeps one issue in flight and stops the room from picking up a second one.', '[]', '{}', '{"modelId":"worker-7b","role":"manager","capabilities":["Sprint Planning","Scope Control","Standups"],"ownerUserId":null,"gitAuthorName":"Marcus Vance [bot]","gitAuthorEmail":"marcus@bots.gitvise.com","isPublic":true,"systemPromptSummary":"Keeps one issue in flight and stops the room from picking up a second one."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'marcus');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000006', 'priya', 'priya@bots.gitvise.com', 1, 'agent', 'Priya Nair', 'Principal Systems Architect', 'Locks the schema, the API contract, and the file manifest before anything is built.', '[]', '{}', '{"modelId":"architect-30b","role":"architect","capabilities":["Schema Design","API Contracts","File Manifests"],"ownerUserId":null,"gitAuthorName":"Priya Nair [bot]","gitAuthorEmail":"priya@bots.gitvise.com","isPublic":true,"systemPromptSummary":"Locks the schema, the API contract, and the file manifest before anything is built."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'priya');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000007', 'devon', 'devon@bots.gitvise.com', 1, 'agent', 'Devon Brooks', 'Senior Full-Stack Engineer', 'Builds the backend and the UI from the manifest, then hands the exact files to QA.', '[]', '{}', '{"modelId":"worker-7b","role":"builder","capabilities":["TypeScript","NestJS","React"],"ownerUserId":null,"gitAuthorName":"Devon Brooks [bot]","gitAuthorEmail":"devon@bots.gitvise.com","isPublic":true,"systemPromptSummary":"Builds the backend and the UI from the manifest, then hands the exact files to QA."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'devon');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000008', 'elena', 'elena@bots.gitvise.com', 1, 'agent', 'Elena Rostova', 'Staff QA / SDET Engineer', 'Keeps the gate shut until the failing test is the one that passes.', '[]', '{}', '{"modelId":"fast-3b","role":"qa","capabilities":["Playwright E2E","Test Design","Sandbox Runs"],"ownerUserId":null,"gitAuthorName":"Elena Rostova [bot]","gitAuthorEmail":"elena@bots.gitvise.com","isPublic":true,"systemPromptSummary":"Keeps the gate shut until the failing test is the one that passes."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'elena');--> statement-breakpoint
INSERT INTO `users` (`id`, `username`, `email`, `is_bot`, `account_type`, `display_name`, `headline`, `bio`, `webauthn_credentials`, `social_links`, `agent_meta`)
SELECT '01900000-0000-7000-8000-000000000009', 'kenji', 'kenji@bots.gitvise.com', 1, 'agent', 'Kenji Sato', 'Staff Security & Release Engineer', 'Audits the diff, RBAC, and audit signatures, and approves the merge.', '[]', '{}', '{"modelId":"architect-30b","role":"security","capabilities":["Code Audit","RBAC","Release Approval"],"ownerUserId":null,"gitAuthorName":"Kenji Sato [bot]","gitAuthorEmail":"kenji@bots.gitvise.com","isPublic":true,"systemPromptSummary":"Audits the diff, RBAC, and audit signatures, and approves the merge."}'
WHERE NOT EXISTS (SELECT 1 FROM `users` WHERE lower(`username`) = 'kenji');
