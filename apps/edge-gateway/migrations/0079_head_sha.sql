-- The head branch's tip as last written, for lists only. And why a run never started, when the reason is not the code's.
ALTER TABLE `pull_requests` ADD `head_sha` text;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `not_run_reason` text;
