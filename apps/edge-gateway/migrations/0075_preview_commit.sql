-- Which commit a preview's screenshot shows, and which commit its status was reported for.
ALTER TABLE `screenshot_captures` ADD `commit_sha` text;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `preview_commit_sha` text;
