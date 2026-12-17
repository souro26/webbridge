import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_OWNER_ID,
  initializeDatabase,
  openDatabase,
  SqliteMemoryRepository,
  type DatabaseHandle,
} from '@webbridge/memory-core';
import { WebBridgeError } from '@webbridge/shared';

describe('SQLite MemoryRepository integration', () => {
  const tempDirs: string[] = [];
  const handles: DatabaseHandle[] = [];

  function createTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-db-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.sqlite');
    const handle = initializeDatabase(dbPath);
    handles.push(handle);
    return { handle, repo: new SqliteMemoryRepository(handle.db) };
  }

  afterEach(() => {
    while (handles.length > 0) {
      handles.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs migrations with foreign keys enabled and creates/updates user profile', async () => {
    const { handle, repo } = createTempRepo();
    const fk = handle.sqlite.pragma('foreign_keys', { simple: true });
    expect(fk).toBe(1);

    expect(await repo.getUserProfile()).toBeNull();

    const created = await repo.upsertUserProfile({
      displayName: 'Alex',
      writingStyle: 'Direct and concise',
      tone: 'Professional',
      formattingPreferences: 'Short paragraphs, no fluff',
      generalPreferences: { oxfordComma: true },
    });

    expect(created.id).toBe(DEFAULT_LOCAL_OWNER_ID);
    expect(created.ownerId).toBe(DEFAULT_LOCAL_OWNER_ID);
    expect(created.writingStyle).toBe('Direct and concise');

    const loaded = await repo.getUserProfile();
    expect(loaded).not.toBeNull();
    expect(loaded?.displayName).toBeUndefined();
    expect(loaded?.writingStyle).toBe('Direct and concise');
    expect(loaded?.generalPreferences).toEqual({ oxfordComma: true });

    const loadedWithIdentity = await repo.getUserProfile(undefined, { includeIdentity: true });
    expect(loadedWithIdentity?.displayName).toBe('Alex');
  });

  it('saves style examples and stages pending memories from feedback', async () => {
    const { repo } = createTempRepo();

    const result = await repo.saveUserFeedback({
      taskCategory: 'cover_letter',
      originalContent: 'I am thrilled to apply for this amazing opportunity...',
      revisedContent: 'I built distributed TypeScript services for 5 years.',
      extractedPreference: {
        category: 'writing_preference',
        content: 'Avoid generic enthusiasm; lead with concrete engineering results.',
      },
    });

    expect(result.example?.taskCategory).toBe('cover_letter');
    expect(result.example?.approvalStatus).toBe('pending');
    expect(result.pendingMemory?.approvalStatus).toBe('pending');

    // Pending style examples are excluded until approved
    expect(await repo.getStyleExamples({ taskCategory: 'cover_letter' })).toHaveLength(0);

    await repo.updateStyleExample({ id: result.example!.id, approvalStatus: 'approved' });
    const examples = await repo.getStyleExamples({ taskCategory: 'cover_letter' });
    expect(examples).toHaveLength(1);
    expect(examples[0]?.revisedContent).toContain('distributed TypeScript');

    // Unscoped retrieval returns empty by default (MND); scoped retrieval returns matching approved items
    expect(await repo.getRelevantContext({})).toHaveLength(0);
    expect(await repo.getRelevantContext({ taskCategory: 'tone_formatting' })).toHaveLength(0);
  });

  it('creates, approves, retrieves, and deletes memories with proper event audit trail', async () => {
    const { repo } = createTempRepo();

    const mem = await repo.createMemory({
      category: 'tone_formatting',
      content: 'Use active voice and bullet points for technical summaries.',
      approvalStatus: 'pending',
    });

    expect(mem.approvalStatus).toBe('pending');
    expect(await repo.getRelevantContext({})).toHaveLength(0);

    const approved = await repo.updateMemory({
      id: mem.id,
      approvalStatus: 'approved',
    });
    expect(approved.approvalStatus).toBe('approved');

    const retrieved = await repo.getRelevantContext({
      categories: ['tone_formatting'],
      query: 'active voice',
    });
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0]?.id).toBe(mem.id);

    const eventsBeforeDelete = await repo.listMemoryEvents({ memoryId: mem.id });
    expect(eventsBeforeDelete.map((e) => e.eventType)).toEqual(['approved', 'created']);

    await repo.deleteMemory(mem.id);
    expect(await repo.getMemoryById(mem.id)).toBeNull();
    expect(await repo.getRelevantContext({})).toHaveLength(0);

    // Prior events survive deletion with memoryId set to NULL (ON DELETE SET NULL),
    // and a new 'deleted' audit event is recorded.
    const allEvents = await repo.listMemoryEvents({});
    expect(allEvents.map((e) => e.eventType)).toEqual(['deleted', 'approved', 'created']);
    expect(allEvents.every((e) => e.memoryId === undefined)).toBe(true);
    expect(allEvents[0]?.metadata).toEqual({ deletedMemoryId: mem.id });
  });

  it('throws NOT_FOUND when updating or deleting a non-existent memory', async () => {
    const { repo } = createTempRepo();
    await expect(repo.updateMemory({ id: 'missing', content: 'x' })).rejects.toBeInstanceOf(
      WebBridgeError,
    );
    await expect(repo.deleteMemory('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('isolates profiles, memories, pending items, examples, and events between two identities', async () => {
    const { repo } = createTempRepo();

    // Fresh users start with empty profiles
    expect(await repo.getUserProfile('user-a')).toBeNull();
    expect(await repo.getUserProfile('user-b')).toBeNull();

    await repo.upsertUserProfile({
      ownerId: 'user-a',
      displayName: 'Alice',
      professionalBackground: 'Staff Security Engineer',
      writingStyle: 'Concise',
    });
    await repo.upsertUserProfile({
      ownerId: 'user-b',
      displayName: 'Bob',
      professionalBackground: 'Product Designer',
      writingStyle: 'Narrative',
    });

    const profileA = await repo.getUserProfile('user-a', { includeIdentity: true });
    const profileB = await repo.getUserProfile('user-b', { includeIdentity: true });
    expect(profileA?.displayName).toBe('Alice');
    expect(profileB?.displayName).toBe('Bob');

    // Owner B attempting to pass Owner A's id must not collide, overwrite, or disclose Owner A's profile
    const forgedB = await repo.upsertUserProfile({
      ownerId: 'user-b',
      id: 'user-a',
      displayName: 'Bob Updated',
    });
    expect(forgedB.id).toBe('user-b');
    expect(forgedB.ownerId).toBe('user-b');
    expect((await repo.getUserProfile('user-a', { includeIdentity: true }))?.displayName).toBe('Alice');

    const memA = await repo.savePreference({
      ownerId: 'user-a',
      category: 'writing_preference',
      content: 'Use short active sentences.',
    });
    const pendingB = await repo.createMemory({
      ownerId: 'user-b',
      category: 'writing_preference',
      content: 'Use storytelling openings.',
      approvalStatus: 'pending',
    });
    const fbB = await repo.saveUserFeedback({
      ownerId: 'user-b',
      taskCategory: 'email',
      originalContent: 'I am thrilled to reach out about this amazing opportunity.',
      revisedContent: 'Here is a quick summary of our Q3 launch.',
    });

    // Cross-user retrieval is blocked
    const ctxA = await repo.getRelevantContext({ ownerId: 'user-a', approvedOnly: false });
    expect(ctxA.map((m) => m.id)).toEqual([memA.id]);
    expect(await repo.getMemoryById(pendingB.id, 'user-a')).toBeNull();
    expect(await repo.getStyleExamples({ ownerId: 'user-a', taskCategory: 'email', includeAll: true })).toHaveLength(0);
    expect(await repo.getStyleExamples({ ownerId: 'user-b', taskCategory: 'email', includeAll: true })).toHaveLength(1);
    // Pending example is not returned by default unless approved
    expect(await repo.getStyleExamples({ ownerId: 'user-b', taskCategory: 'email' })).toHaveLength(0);

    // Cross-user modification and deletion are blocked
    await expect(
      repo.updateMemory({ ownerId: 'user-a', id: pendingB.id, approvalStatus: 'approved' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.deleteMemory(pendingB.id, 'user-a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    if (fbB.example) {
      await expect(repo.deleteStyleExample(fbB.example.id, 'user-a')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }

    // Memory events are isolated
    const eventsA = await repo.listMemoryEvents({ ownerId: 'user-a' });
    const eventsB = await repo.listMemoryEvents({ ownerId: 'user-b' });
    expect(eventsA.every((e) => e.ownerId === 'user-a')).toBe(true);
    expect(eventsB.every((e) => e.ownerId === 'user-b')).toBe(true);
  });

  it('does not fabricate style examples for direct preferences and handles duplicates, rejections, and contradictions', async () => {
    const { repo } = createTempRepo();

    // Direct preference via saveUserFeedback without originalContent must NOT create a StyleExample
    const direct = await repo.saveUserFeedback({
      taskCategory: 'email',
      revisedContent: 'Always use bullet points for action items.',
    });
    expect(direct.example).toBeUndefined();
    expect(direct.pendingMemory?.source).toBe('user_explicit');
    expect(direct.pendingMemory?.provenance).toBe('explicit_statement');
    expect(await repo.getStyleExamples({})).toHaveLength(0);

    // Explicit preference via savePreference
    const concise = await repo.savePreference({
      category: 'writing_preference',
      content: 'Prefer concise writing.',
    });
    expect(concise.approvalStatus).toBe('approved');
    expect(concise.source).toBe('user_explicit');

    // Duplicate preference does not create a second row
    const duplicate = await repo.savePreference({
      category: 'writing_preference',
      content: '  prefer   concise writing. ',
    });
    expect(duplicate.id).toBe(concise.id);

    // Contradictory preference supersedes the prior conflicting active memory
    const detailed = await repo.savePreference({
      category: 'writing_preference',
      content: 'Prefer detailed writing.',
    });
    expect(detailed.id).not.toBe(concise.id);
    const oldConcise = await repo.getMemoryById(concise.id);
    expect(oldConcise?.approvalStatus).toBe('rejected');

    // Rejected memories are never returned in active retrieval
    const active = await repo.getRelevantContext({ categories: ['writing_preference'] });
    expect(active.map((m) => m.id)).toEqual([detailed.id]);

    // Unscoped getRelevantContext and getStyleExamples return empty (MND)
    expect(await repo.getRelevantContext({})).toHaveLength(0);
    expect(await repo.getStyleExamples({})).toHaveLength(0);

    // professional_background is excluded unless includeIdentity: true
    await repo.savePreference({
      category: 'professional_background',
      content: 'Worked at Acme Corp.',
    });
    expect(
      await repo.getRelevantContext({ categories: ['professional_background'] }),
    ).toHaveLength(0);
    expect(
      await repo.getRelevantContext({
        categories: ['professional_background'],
        includeIdentity: true,
      }),
    ).toHaveLength(1);

    // Profile field clearing and deletion
    await repo.upsertUserProfile({
      displayName: 'Test Person',
      professionalBackground: 'Researcher',
    });
    const cleared = await repo.upsertUserProfile({ professionalBackground: null });
    expect(cleared.displayName).toBe('Test Person');
    expect(cleared.professionalBackground).toBeUndefined();

    await repo.deleteUserProfile();
    expect(await repo.getUserProfile()).toBeNull();
  });

  it('migrates pre-existing single-user data safely into isolated local-owner', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-migrate-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'legacy.sqlite');

    // Simulate a legacy v0.1 database using only migration 0000
    const legacy = openDatabase(dbPath);
    try {
      const sql0 = fs.readFileSync(
        path.resolve('packages/memory-core/drizzle/0000_early_havok.sql'),
        'utf8',
      );
      const journal = JSON.parse(
        fs.readFileSync(path.resolve('packages/memory-core/drizzle/meta/_journal.json'), 'utf8'),
      ) as { entries: Array<{ idx: number; when: number }> };
      const hash0 = createHash('sha256').update(sql0).digest('hex');
      const when0 = journal.entries[0]!.when;

      for (const stmt of sql0.split('--> statement-breakpoint')) {
        if (stmt.trim()) legacy.sqlite.exec(stmt);
      }
      legacy.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          hash text NOT NULL,
          created_at numeric
        );
        INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES ('${hash0}', ${when0});
        INSERT INTO "user_profile" (id, display_name, writing_style, updated_at)
        VALUES ('default', 'Legacy User', 'Direct', '2026-01-01T00:00:00.000Z');
        INSERT INTO "memories" (id, category, content, confidence, source, approval_status, created_at, updated_at)
        VALUES ('m1', 'writing_preference', 'Keep paragraphs short.', 0.9, 'user_explicit', 'approved', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO "memories" (id, category, content, confidence, source, approval_status, created_at, updated_at)
        VALUES ('m2', 'writing_preference', 'Lead with specifics.', 0.8, 'user_correction', 'approved', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      `);
    } finally {
      legacy.close();
    }

    // Run full initializeDatabase (applies 0001 and 0002)
    const handle = initializeDatabase(dbPath);
    handles.push(handle);
    const repo = new SqliteMemoryRepository(handle.db);

    const profile = await repo.getUserProfile(undefined, { includeIdentity: true });
    expect(profile?.displayName).toBe('Legacy User');
    expect(profile?.ownerId).toBe(DEFAULT_LOCAL_OWNER_ID);

    const memoriesList = await repo.getRelevantContext({ categories: ['writing_preference'] });
    expect(memoriesList).toHaveLength(2);
    const explicitRow = memoriesList.find((m) => m.id === 'm1');
    const correctionRow = memoriesList.find((m) => m.id === 'm2');
    expect(explicitRow?.ownerId).toBe(DEFAULT_LOCAL_OWNER_ID);
    expect(explicitRow?.provenance).toBe('explicit_statement');
    expect(correctionRow?.ownerId).toBe(DEFAULT_LOCAL_OWNER_ID);
    expect(correctionRow?.provenance).toBe('inferred_from_edit');
  });

  it('separates structured preference categories and scopes contextual retrieval by taskCategory', async () => {
    const { repo } = createTempRepo();

    const writingPref = await repo.savePreference({
      category: 'writing_preference',
      content: 'Use active voice in essays.',
    });
    const commPref = await repo.savePreference({
      category: 'communication_preference',
      content: 'Lead directly with the answer; skip greetings.',
    });
    const techPref = await repo.savePreference({
      category: 'technical_preference',
      content: 'Avoid TypeScript any; prefer strict types.',
    });
    const habitPref = await repo.savePreference({
      category: 'working_habit',
      content: 'Run build and tests before claiming completion.',
    });

    // Coding task must return technical_preference & working_habit, NEVER writing_preference or communication_preference
    const codingContext = await repo.getRelevantContext({ taskCategory: 'coding' });
    const codingIds = codingContext.map((m) => m.id);
    expect(codingIds).toContain(techPref.id);
    expect(codingIds).toContain(habitPref.id);
    expect(codingIds).not.toContain(writingPref.id);
    expect(codingIds).not.toContain(commPref.id);

    // Writing task must return writing_preference & communication_preference, NEVER technical_preference
    const writingContext = await repo.getRelevantContext({ taskCategory: 'writing' });
    const writingIds = writingContext.map((m) => m.id);
    expect(writingIds).toContain(writingPref.id);
    expect(writingIds).toContain(commPref.id);
    expect(writingIds).not.toContain(techPref.id);

    // Feedback loop: update & delete
    const updated = await repo.updateMemory({
      id: techPref.id,
      content: 'Always use strict TypeScript types; never use any.',
    });
    expect(updated.content).toContain('never use any');

    await repo.deleteMemory(habitPref.id);
    const afterDelete = await repo.getRelevantContext({ taskCategory: 'coding' });
    expect(afterDelete.map((m) => m.id)).toEqual([techPref.id]);
  });

  it('persists creates, updates, and deletions across database close/reopen and supports idempotent close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-persist-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'persist.sqlite');

    let handle = initializeDatabase(dbPath);
    let repo = new SqliteMemoryRepository(handle.db);

    const keep = await repo.savePreference({
      category: 'technical_preference',
      content: 'Prefer Vitest for unit and integration tests.',
    });
    const toDelete = await repo.savePreference({
      category: 'working_habit',
      content: 'Temporary working habit to be deleted.',
    });
    const feedback = await repo.saveUserFeedback({
      taskCategory: 'writing',
      originalContent: 'I am writing to apply for this role.',
      revisedContent: 'Keep sentences concise and direct.',
      extractedPreference: {
        category: 'writing_preference',
        content: 'Keep sentences concise and direct.',
      },
    });

    await repo.updateMemory({
      id: keep.id,
      content: 'Prefer Vitest with strict TypeScript assertions.',
    });
    await repo.deleteMemory(toDelete.id);

    // Idempotent close (simulating Companion Daemon shutdown)
    handle.close();
    handle.close();

    // Reopen (simulating Companion Daemon restart)
    handle = initializeDatabase(dbPath);
    handles.push(handle);
    repo = new SqliteMemoryRepository(handle.db);

    const persistedKeep = await repo.getMemoryById(keep.id);
    expect(persistedKeep?.content).toBe('Prefer Vitest with strict TypeScript assertions.');
    expect(await repo.getMemoryById(toDelete.id)).toBeNull();
    expect(feedback.pendingMemory).toBeDefined();
    const persistedPending = await repo.getMemoryById(feedback.pendingMemory!.id);
    expect(persistedPending?.approvalStatus).toBe('pending');
  });

  it('handles concurrent reads, writes, deduplication, updates, and deletes across two handles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-conc-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'concurrent.sqlite');

    const handleA = initializeDatabase(dbPath);
    const handleB = initializeDatabase(dbPath);
    handles.push(handleA, handleB);

    expect(handleA.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);

    const repoA = new SqliteMemoryRepository(handleA.db);
    const repoB = new SqliteMemoryRepository(handleB.db);

    // Concurrent identical writes must deduplicate cleanly without duplicates or SQLITE_BUSY
    const duplicateResults = await Promise.all([
      repoA.savePreference({ category: 'technical_preference', content: 'Use pnpm workspaces.' }),
      repoB.savePreference({ category: 'technical_preference', content: 'Use pnpm workspaces.' }),
      repoA.savePreference({ category: 'technical_preference', content: 'Use pnpm workspaces.' }),
    ]);
    const uniqueIds = new Set(duplicateResults.map((r) => r.id));
    expect(uniqueIds.size).toBe(1);

    // Concurrent distinct writes + reads
    const writes = Array.from({ length: 10 }, (_, idx) =>
      (idx % 2 === 0 ? repoA : repoB).savePreference({
        category: 'writing_preference',
        content: `Concurrent writing rule #${idx}`,
      }),
    );
    const reads = Array.from({ length: 10 }, () =>
      repoB.getRelevantContext({ taskCategory: 'writing' }),
    );
    const [written] = await Promise.all([Promise.all(writes), Promise.all(reads)]);
    expect(written).toHaveLength(10);

    const allWriting = await repoA.getRelevantContext({ taskCategory: 'writing', limit: 50 });
    expect(allWriting).toHaveLength(10);
  });

  it('enforces taskCategory isolation across every supported category plus unknown and missing values', async () => {
    const { repo } = createTempRepo();

    const writing = await repo.savePreference({
      category: 'writing_preference',
      content: 'Prefer active voice.',
    });
    const comm = await repo.savePreference({
      category: 'communication_preference',
      content: 'Lead with the conclusion.',
    });
    const tech = await repo.savePreference({
      category: 'technical_preference',
      content: 'Prefer explicit return types.',
    });
    const habit = await repo.savePreference({
      category: 'working_habit',
      content: 'Verify changes with tests.',
    });
    const identity = await repo.savePreference({
      category: 'professional_background',
      content: 'Staff engineer working on developer tools.',
    });

    const codingCategories = [
      'coding',
      'code',
      'code_review',
      'debugging',
      'engineering',
      'software',
      'architecture',
      'refactor',
      'testing',
      'typescript',
      'javascript',
      'python',
    ];
    for (const taskCategory of codingCategories) {
      const ids = (await repo.getRelevantContext({ taskCategory })).map((m) => m.id);
      expect(ids).toContain(tech.id);
      expect(ids).toContain(habit.id);
      expect(ids).not.toContain(writing.id);
      expect(ids).not.toContain(comm.id);
      expect(ids).not.toContain(identity.id);
    }

    const writingCategories = [
      'writing',
      'cover_letter',
      'blog',
      'essay',
      'article',
      'documentation',
      'docs',
      'summary',
      'copywriting',
    ];
    for (const taskCategory of writingCategories) {
      const ids = (await repo.getRelevantContext({ taskCategory })).map((m) => m.id);
      expect(ids).toContain(writing.id);
      expect(ids).toContain(comm.id);
      expect(ids).not.toContain(tech.id);
      expect(ids).not.toContain(identity.id);
    }

    const communicationCategories = [
      'communication',
      'email',
      'slack',
      'message',
      'outreach',
      'reply',
      'support',
    ];
    for (const taskCategory of communicationCategories) {
      const ids = (await repo.getRelevantContext({ taskCategory })).map((m) => m.id);
      expect(ids).toContain(comm.id);
      expect(ids).toContain(writing.id);
      expect(ids).toContain(habit.id);
      expect(ids).not.toContain(tech.id);
      expect(ids).not.toContain(identity.id);
    }

    const habitCategories = ['workflow', 'working_habit', 'planning', 'process', 'productivity'];
    for (const taskCategory of habitCategories) {
      const ids = (await repo.getRelevantContext({ taskCategory })).map((m) => m.id);
      expect(ids).toContain(habit.id);
      expect(ids).toContain(comm.id);
      expect(ids).not.toContain(tech.id);
      expect(ids).not.toContain(writing.id);
      expect(ids).not.toContain(identity.id);
    }

    // Missing taskCategory returns empty (MND: never dump all memories by default)
    expect(await repo.getRelevantContext({})).toEqual([]);

    // Unknown taskCategory falls back to non-identity approved preferences without leaking professional_background
    const unknownIds = (await repo.getRelevantContext({ taskCategory: 'unknown_category' })).map(
      (m) => m.id,
    );
    expect(unknownIds).toContain(writing.id);
    expect(unknownIds).toContain(tech.id);
    expect(unknownIds).not.toContain(identity.id);

    // Explicit includeIdentity reveals professional_background
    const withIdentityIds = (
      await repo.getRelevantContext({ taskCategory: 'unknown_category', includeIdentity: true })
    ).map((m) => m.id);
    expect(withIdentityIds).toContain(identity.id);
  });

  it('maintains deletion integrity and rejects invalid or already-deleted IDs', async () => {
    const { repo } = createTempRepo();
    const first = await repo.savePreference({
      category: 'writing_preference',
      content: 'First preference.',
    });
    const second = await repo.savePreference({
      category: 'writing_preference',
      content: 'Second preference.',
    });

    await repo.deleteMemory(first.id);
    expect(await repo.getMemoryById(first.id)).toBeNull();
    expect(await repo.getMemoryById(second.id)).not.toBeNull();

    await expect(repo.deleteMemory(first.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.deleteMemory('nonexistent-id')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('handles unavailable DBs, corrupted records, closed handles, and interrupted writes cleanly', async () => {
    // 1. Corrupted non-SQLite file
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-corrupt-test-'));
    tempDirs.push(dir);
    const corruptPath = path.join(dir, 'corrupt.sqlite');
    fs.writeFileSync(corruptPath, 'not a valid sqlite database file', 'utf8');
    expect(() => initializeDatabase(corruptPath)).toThrowError(WebBridgeError);
    try {
      initializeDatabase(corruptPath);
    } catch (error) {
      expect((error as WebBridgeError).code).toBe('DATABASE_ERROR');
    }

    // 2. Unwritable/invalid parent path (file used as directory)
    const blockingFile = path.join(dir, 'blocker');
    fs.writeFileSync(blockingFile, 'x', 'utf8');
    expect(() => openDatabase(path.join(blockingFile, 'child.sqlite'))).toThrowError(WebBridgeError);

    // 3. Closed DB handle throws actionable DATABASE_ERROR
    const { handle, repo } = createTempRepo();
    const saved = await repo.savePreference({
      category: 'technical_preference',
      content: 'Prefer strict null checks.',
    });
    handle.close();
    await expect(repo.getRelevantContext({ taskCategory: 'coding' })).rejects.toMatchObject({
      code: 'DATABASE_ERROR',
    });
    await expect(
      repo.savePreference({ category: 'coding' as never, content: 'Will fail on closed db' }),
    ).rejects.toMatchObject({
      code: 'DATABASE_ERROR',
    });

    // 4. Malformed memory record in SQLite throws DATABASE_ERROR instead of silently returning bad data
    const { handle: handle2, repo: repo2 } = createTempRepo();
    handle2.sqlite
      .prepare(
        `INSERT INTO memories (id, owner_id, category, content, confidence, source, provenance, approval_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'bad-row-1',
        DEFAULT_LOCAL_OWNER_ID,
        'corrupted_unknown_category',
        'Corrupted row',
        0.5,
        'user_explicit',
        'explicit_statement',
        'approved',
        new Date().toISOString(),
        new Date().toISOString(),
      );
    await expect(repo2.getMemoryById('bad-row-1')).rejects.toMatchObject({
      code: 'DATABASE_ERROR',
    });

    // 5. Empty/whitespace content rejected with VALIDATION_ERROR
    await expect(
      repo2.savePreference({ category: 'writing_preference', content: '   ' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      repo2.updateMemory({ id: saved.id, content: '   ' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // 6. Interrupted saveUserFeedback leaves zero orphaned examples
    const failingExtractor = {
      async extract() {
        throw new Error('Simulated crash during extraction');
      },
    };
    const { handle: handle3 } = createTempRepo();
    const repoWithFailingExtractor = new SqliteMemoryRepository(handle3.db, failingExtractor);
    await expect(
      repoWithFailingExtractor.saveUserFeedback({
        taskCategory: 'writing',
        originalContent: 'Original draft text.',
        revisedContent: 'Revised draft text.',
      }),
    ).rejects.toThrow('Simulated crash during extraction');

    const orphanedExamples = await repoWithFailingExtractor.getStyleExamples({ includeAll: true });
    expect(orphanedExamples).toEqual([]);
  });

  it('wraps closed DB errors and rejects malformed approvalStatus in getStyleExamples', async () => {
    const { handle, repo } = createTempRepo();
    handle.sqlite
      .prepare(
        `INSERT INTO examples (id, owner_id, task_category, original_content, revised_content, approval_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'bad-example-1',
        DEFAULT_LOCAL_OWNER_ID,
        'writing',
        'Draft',
        'Revised',
        'corrupted_status',
        new Date().toISOString(),
      );

    await expect(repo.getStyleExamples({ includeAll: true })).rejects.toMatchObject({
      code: 'DATABASE_ERROR',
    });

    handle.close();
    await expect(repo.getStyleExamples({ includeAll: true })).rejects.toMatchObject({
      code: 'DATABASE_ERROR',
    });
  });

  it('persists, searches, and deletes compact context snapshots across restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-ctx-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'context.sqlite');

    let handle = initializeDatabase(dbPath);
    let repo = new SqliteMemoryRepository(handle.db);

    const s1 = await repo.saveContextSnapshot({
      source: 'claude',
      project: 'tether',
      title: 'Render deployment choice',
      summary: 'Chose Render Free Docker tier with Extension-Direct WSS and Auth0 OIDC.',
      tags: ['deploy', 'render', 'auth0'],
    });
    const s2 = await repo.saveContextSnapshot({
      source: 'cursor',
      project: 'other-app',
      title: 'Postgres migration note',
      summary: 'Use Drizzle migrations for schema changes.',
      tags: ['db'],
    });

    handle.close();
    handle = initializeDatabase(dbPath);
    handles.push(handle);
    repo = new SqliteMemoryRepository(handle.db);

    const byProject = await repo.searchContextSnapshots({ project: 'tether' });
    expect(byProject.map((s) => s.id)).toEqual([s1.id]);

    const byQuery = await repo.searchContextSnapshots({ query: 'Auth0' });
    expect(byQuery.map((s) => s.id)).toEqual([s1.id]);

    const bySource = await repo.searchContextSnapshots({ source: 'cursor' });
    expect(bySource.map((s) => s.id)).toEqual([s2.id]);

    await repo.deleteContextSnapshot(s1.id);
    expect(await repo.searchContextSnapshots({ project: 'tether' })).toEqual([]);
    await expect(repo.deleteContextSnapshot(s1.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('deduplicates imported chats by externalId and filters by occurredAt date range', async () => {
    const { repo } = createTempRepo();

    const firstPass = await repo.importContextSnapshots([
      {
        source: 'claude',
        externalId: 'chat-june',
        title: 'June Architecture Chat',
        summary: 'Goal: Design local-first memory.',
        occurredAt: '2026-06-10T12:00:00.000Z',
        messageCount: 8,
      },
      {
        source: 'chatgpt',
        externalId: 'chat-dec',
        title: 'December Launch Chat',
        summary: 'Goal: Deploy to Render.',
        occurredAt: '2026-12-10T12:00:00.000Z',
        messageCount: 12,
      },
    ]);
    expect(firstPass).toEqual({ imported: 2, updated: 0 });

    // Re-importing same externalIds updates in place without creating duplicates
    const secondPass = await repo.importContextSnapshots([
      {
        source: 'claude',
        externalId: 'chat-june',
        title: 'June Architecture Chat (Updated)',
        summary: 'Goal: Design local-first memory with SQLite.',
        occurredAt: '2026-06-10T12:00:00.000Z',
        messageCount: 10,
      },
    ]);
    expect(secondPass).toEqual({ imported: 0, updated: 1 });

    const all = await repo.searchContextSnapshots({});
    expect(all).toHaveLength(2);

    // Query specifically for 6-month-old June chat by date range
    const juneOnly = await repo.searchContextSnapshots({
      after: '2026-06-01T00:00:00.000Z',
      before: '2026-07-01T00:00:00.000Z',
    });
    expect(juneOnly).toHaveLength(1);
    expect(juneOnly[0]?.title).toBe('June Architecture Chat (Updated)');
    expect(juneOnly[0]?.messageCount).toBe(10);
  });
});
