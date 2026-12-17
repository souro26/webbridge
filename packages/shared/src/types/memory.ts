export type MemoryCategory =
  | 'writing_preference'
  | 'communication_preference'
  | 'technical_preference'
  | 'working_habit'
  | 'tone_formatting'
  | 'technical_description'
  | 'professional_background'
  | 'repeated_correction'
  | 'approved_example';

export type MemorySource = 'user_explicit' | 'user_correction' | 'approved_example';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export type MemoryEventType =
  | 'created'
  | 'updated'
  | 'approved'
  | 'rejected'
  | 'deleted'
  | 'retrieved';

export type MemoryProvenance = 'explicit_statement' | 'inferred_from_edit' | 'user_profile';

export interface UserProfile {
  id: string;
  ownerId: string;
  displayName?: string;
  professionalBackground?: string;
  writingStyle?: string;
  tone?: string;
  formattingPreferences?: string;
  generalPreferences?: Record<string, unknown>;
  updatedAt: string;
}

export interface MemoryEntry {
  id: string;
  ownerId: string;
  category: MemoryCategory;
  content: string;
  confidence: number;
  source: MemorySource;
  provenance: MemoryProvenance;
  approvalStatus: ApprovalStatus;
  createdAt: string;
  updatedAt: string;
}

export interface StyleExample {
  id: string;
  ownerId: string;
  taskCategory: string;
  originalContent: string;
  revisedContent: string;
  approvalStatus: ApprovalStatus;
  createdAt: string;
}

export interface MemoryEvent {
  id: string;
  ownerId: string;
  eventType: MemoryEventType;
  memoryId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type ContextSource = 'claude' | 'chatgpt' | 'cursor' | 'claude_code' | 'browser' | 'manual';

export interface ContextSnapshot {
  id: string;
  ownerId: string;
  source: ContextSource;
  externalId?: string;
  url?: string;
  project?: string;
  title: string;
  summary: string;
  tags: string[];
  messageCount?: number;
  occurredAt: string;
  createdAt: string;
  updatedAt: string;
}
