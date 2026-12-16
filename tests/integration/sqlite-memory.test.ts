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
});
