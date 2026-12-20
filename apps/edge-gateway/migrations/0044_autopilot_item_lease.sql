-- Hand-written. One worker at a time may hold a card. A queue that delivers the same job twice must not build it twice.
ALTER TABLE `project_autopilot_items` ADD `lease_token` text;--> statement-breakpoint
ALTER TABLE `project_autopilot_items` ADD `lease_expires_at` integer;
