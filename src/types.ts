export interface User {
  id: string;
  email: string;
}

export interface AppPublicConfig {
  allowSignup: boolean;
  mockMode: boolean;
  missingRecordingKeyMessage: string | null;
  missingLinkKeyMessage: string | null;
  limits: {
    maxChunkMb: number;
    maxRecordingMb: number;
    maxRecordingHours: number;
    maxLinkMb: number;
    maxLinkMinutes: number;
  };
}

export interface AuthMeResponse {
  authenticated: boolean;
  user: User | null;
  config: AppPublicConfig;
}

export type RecordingStatus = 'recording' | 'processing' | 'done' | 'failed';
export type ProcessingStep =
  | 'idle'
  | 'uploading'
  | 'joining'
  | 'transcribing'
  | 'summarising'
  | 'done'
  | 'failed';

export interface RecordingSession {
  id: string;
  user_id: string;
  status: RecordingStatus;
  processing_step: ProcessingStep;
  total_bytes: number;
  duration_seconds: number;
  chunk_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface TranscriptUtterance {
  speaker?: string;
  timestamp?: string;
  text: string;
}

export interface DecisionItem {
  id?: string;
  text: string;
  quote: string;
  speaker?: string;
  timestamp?: string;
  checked?: boolean;
}

export interface TakeawayItem {
  id?: string;
  text: string;
  quote?: string;
  speaker?: string;
  timestamp?: string;
  checked?: boolean;
}

export interface ActionItem {
  text: string;
  owner?: string;
}

export interface StoredSummaryContent {
  kind: 'recording' | 'link';
  title: string;
  overview: string;
  summary: string;
  key_points: string[];
  decisions: DecisionItem[];
  key_takeaways: TakeawayItem[];
  action_items: ActionItem[];
  open_questions: string[];
  transcript: TranscriptUtterance[];
  source_url?: string;
}

export interface SavedResult {
  id: string;
  user_id: string;
  recording_id: string | null;
  kind: 'recording' | 'link';
  title: string;
  source_url: string | null;
  content: StoredSummaryContent;
  created_at: string;
  updated_at: string;
}
