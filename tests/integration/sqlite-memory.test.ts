import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  initializeDatabase,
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

    expect(created.id).toBe('default');
    expect(created.writingStyle).toBe('Direct and concise');

    const loaded = await repo.getUserProfile();
    expect(loaded).not.toBeNull();
    expect(loaded?.displayName).toBe('Alex');
    expect(loaded?.generalPreferences).toEqual({ oxfordComma: true });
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

    expect(result.example.taskCategory).toBe('cover_letter');
    expect(result.pendingMemory?.approvalStatus).toBe('pending');

    const examples = await repo.getStyleExamples({ taskCategory: 'cover_letter' });
    expect(examples).toHaveLength(1);
    expect(examples[0]?.revisedContent).toContain('distributed TypeScript');

    // Pending memories are excluded from approvedOnly retrieval by default.
    expect(await repo.getRelevantContext({})).toHaveLength(0);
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
});
