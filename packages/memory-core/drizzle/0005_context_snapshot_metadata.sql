ALTER TABLE `context_snapshots` ADD `external_id` text;
--> statement-breakpoint
ALTER TABLE `context_snapshots` ADD `url` text;
--> statement-breakpoint
ALTER TABLE `context_snapshots` ADD `message_count` integer;
--> statement-breakpoint
ALTER TABLE `context_snapshots` ADD `occurred_at` text DEFAULT '' NOT NULL;
--> statement-breakpoint
UPDATE `context_snapshots` SET `occurred_at` = `created_at` WHERE `occurred_at` = '';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_context_snapshots_source_ext` ON `context_snapshots` (`owner_id`, `source`, `external_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_context_snapshots_occurred` ON `context_snapshots` (`owner_id`, `occurred_at`);
