# WebBridge Milestone 5 — Style Memory Reliability Audit Report

## 1. Areas Inspected

- **SQLite client & migrations:** `packages/memory-core/src/db/client.ts`, `packages/memory-core/src/db/schema.ts`
- **Memory repository & task-category filtering:** `packages/memory-core/src/repository.ts`
- **Deterministic preference extractor:** `packages/memory-core/src/extractor.ts`
- **Shared memory types & Zod schemas:** `packages/shared/src/types/memory.ts`, `packages/shared/src/schemas/memory.ts`
- **MCP memory tools & server lifecycle:** `apps/mcp-server/src/tools/memoryTools.ts`, `apps/mcp-server/src/services/server.ts`
- **Existing tests:** `tests/integration/sqlite-memory.test.ts`, `tests/unit/memory-extractor.test.ts`, `tests/integration/mcp-server.test.ts`

## 2. Bugs & Reliability Gaps Discovered

1. **Missing SQLite `busy_timeout` pragma and non-idempotent `close()` (`packages/memory-core/src/db/client.ts`):**
   - `openDatabase` configured `journal_mode = WAL` and `foreign_keys = ON`, but did not configure `busy_timeout`, increasing the risk of immediate `SQLITE_BUSY` errors under concurrent reads/writes or daemon restarts.
   - `DatabaseHandle.close()` called `sqlite.close()` unconditionally without checking `sqlite.open`.
   - `openDatabase` and `initializeDatabase` did not wrap SQLite/migration errors into `WebBridgeError('DATABASE_ERROR', ...)` or close partially opened handles on migration failure.
2. **Non-atomic `saveUserFeedback` write path (`packages/memory-core/src/repository.ts`):**
   - `saveUserFeedback` inserted the `StyleExample` row into SQLite *before* running `this.extractor.extract(...)` and `insertMemoryWithDedupeAndContradictions(...)`. If extraction or memory insertion threw, an orphaned `StyleExample` remained committed in SQLite.
3. **Unvalidated malformed DB rows & raw SQLite driver errors (`packages/memory-core/src/repository.ts`):**
   - `mapMemoryRow` cast `row.category`, `row.source`, `row.provenance`, and `row.approvalStatus` with TypeScript `as` assertions without runtime validation, allowing corrupted rows to propagate silently.
   - `getUserProfile`, `upsertUserProfile`, and `listMemoryEvents` called `JSON.parse(...)` without guarding corrupted JSON payloads.
   - Repository methods did not wrap `better-sqlite3` runtime failures (such as closed DB handles or SQLite corruption) into actionable `WebBridgeError('DATABASE_ERROR', ...)`.
4. **Repository-level empty content acceptance (`packages/memory-core/src/repository.ts`):**
   - While MCP Zod schemas validate `.min(1)`, direct calls to `createMemory`, `savePreference`, `updateMemory`, or `saveUserFeedback` with whitespace-only strings (`"   "`) trimmed to `""` and persisted empty content.
5. **Inline `resolveCategoriesForTask` declaration (`packages/memory-core/src/repository.ts`):**
   - `resolveCategoriesForTask` and its task-category sets were declared inside `getRelevantContext()` rather than at module scope. (Note: SQL-level filtering via `inArray(memories.category, effectiveCategories)` was already in place and verified.)

## 3. Fixes Implemented

- **`packages/memory-core/src/db/client.ts`:**
  - Added `sqlite.pragma('busy_timeout = 5000')` in `openDatabase` before `journal_mode = WAL`.
  - Made `DatabaseHandle.close()` idempotent via `if (sqlite?.open) sqlite.close()`.
  - Wrapped `openDatabase` and `initializeDatabase` failures in `WebBridgeError('DATABASE_ERROR', ...)` and ensured `initializeDatabase` closes the handle if `migrate(...)` fails.
- **`packages/memory-core/src/repository.ts`:**
  - Added runtime validation in `mapMemoryRow` for `category`, `source`, `provenance`, `approvalStatus`, and non-empty `content`, throwing `WebBridgeError('DATABASE_ERROR', ...)` on malformed records.
  - Added `parseJsonRecord` to safely parse `generalPreferencesJson` and `metadataJson` and throw `WebBridgeError('DATABASE_ERROR', ...)` on corrupted JSON.
  - Added `runDb` wrapper across repository operations so unavailable/closed/corrupted SQLite handles return actionable `WebBridgeError('DATABASE_ERROR', ...)` errors.
  - Added `requireNonEmptyContent` validation (`VALIDATION_ERROR`) in `createMemory`, `savePreference`, `updateMemory`, and `saveUserFeedback`.
  - Updated `saveUserFeedback` to run `this.extractor.extract(...)` *before* opening a SQLite transaction, then execute both `examples` insertion and `insertMemoryWithDedupeAndContradictions(...)` atomically inside `this.db.transaction(...)`.
  - Moved `CODING_TASKS`, `WRITING_TASKS`, `COMMUNICATION_TASKS`, `HABIT_TASKS`, and `resolveCategoriesForTask` to module scope while preserving repository-level SQL `inArray` filtering.

## 4. Tests Added

- **`tests/integration/sqlite-memory.test.ts`:**
  - Persistence across `initializeDatabase` close/reopen (simulating Companion Daemon restarts) for preferences, feedback, updates, and deletions, plus idempotent `handle.close()`.
  - Concurrent reads, writes, deduplication, updates, and deletes across two concurrent file-backed `DatabaseHandle` instances (`busy_timeout = 5000` + WAL).
  - Exhaustive `taskCategory` isolation across every supported category in `CODING_TASKS`, `WRITING_TASKS`, `COMMUNICATION_TASKS`, and `HABIT_TASKS`, plus missing (`[]`) and unknown (`taskCategory`) behavior and `professional_background` isolation.
  - Deletion integrity (survives restart, unrelated memories untouched, double-delete and invalid ID return `NOT_FOUND`).
  - Failure handling: corrupted non-SQLite file (`DATABASE_ERROR`), unwritable DB path (`DATABASE_ERROR`), closed DB handle (`DATABASE_ERROR`), malformed DB row (`DATABASE_ERROR`), whitespace content (`VALIDATION_ERROR`), and interrupted `saveUserFeedback` leaving zero orphaned `StyleExample` rows.
- **`tests/integration/style-memory-cross-client.test.ts`:**
  - End-to-end integration test with real Gateway + WSS tunnel + Companion Daemon + file-backed `webbridge.sqlite` + two independent remote MCP `StreamableHTTPClientTransport` clients (simulating Claude.ai and ChatGPT Web): verifies cross-client create/read/update/delete consistency, task-category isolation, Gateway session invalidation on Companion disconnect, and persistence across Companion Daemon restart with fresh MCP sessions.

## 5. Build, Typecheck, and Test Results

Executed after the final edit:

- `pnpm build`: Passed across all 6 workspace packages (`@webbridge/shared`, `@webbridge/browser-core`, `@webbridge/memory-core`, `@webbridge/gateway`, `apps/extension`, `apps/mcp-server`).
- `pnpm typecheck`: Passed across all 6 workspace packages.
- `pnpm test`: `Test Files 23 passed (23)` — `87 passed | 2 skipped (89)` (the 2 skipped tests are pre-existing POSIX-only IPC tests skipped on Windows).

## 6. Remaining Limitations

- **Single-machine local SQLite ownership:** Style Memory lives in the local Companion's SQLite file (`webbridge.sqlite`), so preferences do not roam automatically across separate physical machines without user-managed backup/sync.
- **Simulated vs. live remote clients in automated CI:** `style-memory-cross-client.test.ts` uses two independent `StreamableHTTPClientTransport` MCP clients through the real Gateway and Companion, whereas live Claude.ai and ChatGPT Web UI tests require interactive OAuth sessions in a browser.
- **Gateway control-plane store in local dev:** Local dev runs of the Gateway often use `:memory:` for control-plane metadata; that does not affect Style Memory persistence (which is owned by the Companion's SQLite DB), though Gateway restarts require clients to re-establish MCP sessions.

## 7. Production Readiness Assessment

**Verdict: Ready for single-user production Companion use, with documented operational boundaries.**

Style Memory's SQLite persistence, transaction atomicity, concurrency (`WAL` + `busy_timeout = 5000`), SQL-level `taskCategory` isolation, deletion integrity, and structured failure handling are verified against real file-backed SQLite databases and end-to-end Gateway ↔ Companion MCP routing. Remaining work before multi-device or hosted SaaS scale (cross-machine sync or multi-instance Gateway state) is architectural scope outside Milestone 5.
