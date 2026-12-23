-- Single sign-on per Team: proved email domains, the OpenID Connect connection, who it signs in, and its sessions.
-- sso_sessions has no foreign key on purpose: a cascade would turn a live SSO session into an unrestricted one.
CREATE TABLE `sso_domains` (
	`organization_id` text NOT NULL REFERENCES `organizations`(`id`) ON DELETE cascade,
	`domain` text NOT NULL,
	`token` text NOT NULL,
	`verified_at` integer,
	`checked_at` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT `sso_domains_organization_id_domain_pk` PRIMARY KEY(`organization_id`,`domain`),
	CONSTRAINT `sso_domains_domain_check` CHECK (`domain` = lower(`domain`))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_domains_verified_uidx` ON `sso_domains` (`domain`) WHERE `verified_at` is not null;
--> statement-breakpoint
CREATE TABLE `sso_connections` (
	`organization_id` text PRIMARY KEY NOT NULL REFERENCES `organizations`(`id`) ON DELETE cascade,
	`id` text NOT NULL,
	`issuer` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret_sealed` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_connections_id_uidx` ON `sso_connections` (`id`);
--> statement-breakpoint
CREATE TABLE `sso_identities` (
	`organization_id` text NOT NULL REFERENCES `organizations`(`id`) ON DELETE cascade,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`user_id` text NOT NULL,
	`linked_by` text NOT NULL,
	`removed_at` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT `sso_identities_organization_id_issuer_subject_pk` PRIMARY KEY(`organization_id`,`issuer`,`subject`),
	CONSTRAINT `sso_identities_linked_by_check` CHECK (`linked_by` in ('jit', 'self'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_identities_user_uidx` ON `sso_identities` (`organization_id`,`user_id`);
--> statement-breakpoint
CREATE TABLE `sso_logins` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL REFERENCES `organizations`(`id`) ON DELETE cascade,
	`connection_id` text NOT NULL,
	`verifier` text NOT NULL,
	`nonce` text NOT NULL,
	`return_to` text NOT NULL,
	`link_user_id` text,
	`link_session_id` text,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sso_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`connection_id` text NOT NULL
);
