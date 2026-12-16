CREATE TABLE IF NOT EXISTS `context_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text DEFAULT 'local-owner' NOT NULL,
	`source` text DEFAULT 'manual' NOT NULL,
	`project` text,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_context_snapshots_owner_updated` ON `context_snapshots` (`owner_id`, `updated_at`);
