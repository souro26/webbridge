# Database Design — WebBridge v0.1

WebBridge uses **SQLite** with **Drizzle ORM** (`packages/memory-core`). SQLite runs in WAL mode (`PRAGMA journal_mode = WAL`) with foreign keys enforced (`PRAGMA foreign_keys = ON`).

Default database path: `~/.webbridge/webbridge.sqlite` (overridable via `WEBBRIDGE_DB_PATH`).

## 1. Tables

### `user_profile`
Stores global user writing and formatting preferences.

| Column | Type | Constraints | Notes |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | Profile identifier (e.g. `'default'`) |
| `display_name` | `TEXT` | Nullable | Optional display name |
| `writing_style` | `TEXT` | Nullable | High-level writing style summary |
| `tone` | `TEXT` | Nullable | Preferred tone (e.g. direct, concise) |
| `formatting_preferences` | `TEXT` | Nullable | Markdown, bullet, length rules |
| `general_preferences_json` | `TEXT` | Nullable | Extensible JSON key/value preferences |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

### `memories`
Stores discrete, inspectable personal context items.

| Column | Type | Constraints | Notes |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | UUID |
| `category` | `TEXT` | `NOT NULL` | `writing_preference`, `tone_formatting`, `technical_description`, `professional_background`, `repeated_correction`, `approved_example` |
| `content` | `TEXT` | `NOT NULL` | Human-readable rule or fact |
| `confidence` | `REAL` | `NOT NULL DEFAULT 0.5` | `0.0` to `1.0` |
| `source` | `TEXT` | `NOT NULL` | `user_explicit`, `user_correction`, `approved_example` |
| `approval_status` | `TEXT` | `NOT NULL DEFAULT 'pending'` | `pending`, `approved`, `rejected` |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

### `examples`
Stores before/after pairs showing how the user revised AI output.

| Column | Type | Constraints | Notes |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | UUID |
| `task_category` | `TEXT` | `NOT NULL` | e.g. `cover_letter`, `email`, `summary` |
| `original_content` | `TEXT` | `NOT NULL` | Original AI-generated text |
| `revised_content` | `TEXT` | `NOT NULL` | User-edited text |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

### `memory_events`
Append-only audit log of memory lifecycle events.

| Column | Type | Constraints | Notes |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | UUID |
| `event_type` | `TEXT` | `NOT NULL` | `created`, `updated`, `approved`, `rejected`, `deleted`, `retrieved` |
| `memory_id` | `TEXT` | `REFERENCES memories(id) ON DELETE SET NULL` | Preserves audit trail if memory is deleted |
| `metadata_json` | `TEXT` | Nullable | Optional JSON context |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

### `schema_version`
Tracks manual/bootstrap schema version if needed alongside Drizzle migrations.

## 2. Entity Relationships

- `memory_events.memory_id` → `memories.id` (`ON DELETE SET NULL`).
- `user_profile` and `examples` are independent top-level tables in v0.1.

## 3. Migration Strategy

- Schema is defined in `packages/memory-core/src/db/schema.ts`.
- Migrations are generated with `pnpm db:generate` (`drizzle-kit generate` → `packages/memory-core/drizzle/`).
- Migrations are applied with `pnpm db:migrate` (`drizzle-kit migrate`).
- Breaking column removals or renames must use additive migrations first so existing local databases remain recoverable.
