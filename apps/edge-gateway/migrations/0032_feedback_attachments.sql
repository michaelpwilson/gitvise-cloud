CREATE TABLE `feedback_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	`uploader_user_id` text NOT NULL,
	`report_id` text REFERENCES feedback_reports(id) ON DELETE SET NULL,
	`object_key` text NOT NULL,
	`content_type` text NOT NULL,
	`byte_size` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`uploaded_at` integer,
	CONSTRAINT "feedback_attachments_status_check" CHECK(status in ('pending', 'uploaded')),
	CONSTRAINT "feedback_attachments_content_type_check" CHECK(content_type in ('image/png')),
	CONSTRAINT "feedback_attachments_byte_size_check" CHECK(byte_size > 0 and byte_size <= 5242880)
);
--> statement-breakpoint
CREATE INDEX `feedback_attachments_workspace_uploader_idx` ON `feedback_attachments` (`workspace_id`,`uploader_user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `feedback_attachments_report_idx` ON `feedback_attachments` (`report_id`);
--> statement-breakpoint
CREATE INDEX `feedback_attachments_object_key_idx` ON `feedback_attachments` (`object_key`);
