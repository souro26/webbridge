export type MemoryCategory =
  | 'writing_preference'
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

export interface UserProfile {
  id: string;
  displayName?: string;
  writingStyle?: string;
  tone?: string;
  formattingPreferences?: string;
  generalPreferences?: Record<string, unknown>;
  updatedAt: string;
}

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  content: string;
  confidence: number;
  source: MemorySource;
  approvalStatus: ApprovalStatus;
  createdAt: string;
  updatedAt: string;
}

export interface StyleExample {
  id: string;
  taskCategory: string;
  originalContent: string;
  revisedContent: string;
  createdAt: string;
}

export interface MemoryEvent {
  id: string;
  eventType: MemoryEventType;
  memoryId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
