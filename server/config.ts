import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';

export interface AppConfig {
  port: number;
  transcriptionProvider: string;
  transcriptionApiKey: string;
  llmProvider: string;
  llmApiKey: string;
  geminiApiKey: string;
  databaseUrl: string;
  sqlitePath: string;
  uploadDir: string;
  secretKey: string;
  allowSignup: boolean;
  allowedEmails: string[];
  keepAudio: boolean;
  mockMode: boolean;
  maxLoginAttempts: number;
  loginLockoutMinutes: number;
  maxChunkMb: number;
  maxRecordingMb: number;
  maxRecordingHours: number;
  maxLinkMb: number;
  maxLinkMinutes: number;
  linkAllowedDomains: string[];
}

// Generate an ephemeral per-process fallback secret if SECRET_KEY is unset.
const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

function parseBool(value: string | undefined, defaultVal: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultVal;
  return value.trim().toLowerCase() === 'true';
}

function parsePositiveNumber(value: string | undefined, defaultVal: number): number {
  if (!value || value.trim() === '') return defaultVal;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultVal;
}

function parseCsvList(value: string | undefined): string[] {
  if (!value || value.trim() === '') return [];
  return value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Loads application configuration from environment variables with safe defaults.
 * Accepts an override map so unit tests can run deterministically.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawLlmProvider = (env.LLM_PROVIDER || 'gemini').trim().toLowerCase();
  const llmProvider = rawLlmProvider === 'mock' ? 'mock' : 'gemini';
  const geminiApiKey = (env.GEMINI_API_KEY || '').trim();

  return {
    port: parsePositiveNumber(env.PORT, 3000),
    transcriptionProvider: (env.TRANSCRIPTION_PROVIDER || 'assemblyai').trim().toLowerCase(),
    transcriptionApiKey: (env.TRANSCRIPTION_API_KEY || '').trim(),
    llmProvider,
    llmApiKey: geminiApiKey,
    geminiApiKey,
    databaseUrl: (env.DATABASE_URL || '').trim(),
    sqlitePath: (env.SQLITE_PATH || path.resolve(process.cwd(), 'data', 'meeting_recap.db')).trim(),
    uploadDir: (env.UPLOAD_DIR || path.resolve(process.cwd(), 'uploads')).trim(),
    secretKey: (env.SECRET_KEY || '').trim() || EPHEMERAL_SECRET,
    allowSignup: parseBool(env.ALLOW_SIGNUP, true),
    allowedEmails: parseCsvList(env.ALLOWED_EMAILS).filter((entry) => entry.includes('@')),
    keepAudio: parseBool(env.KEEP_AUDIO, false),
    mockMode: parseBool(env.MOCK_MODE, false),
    maxLoginAttempts: parsePositiveNumber(env.MAX_LOGIN_ATTEMPTS, 5),
    loginLockoutMinutes: parsePositiveNumber(env.LOGIN_LOCKOUT_MINUTES, 15),
    maxChunkMb: parsePositiveNumber(env.MAX_CHUNK_MB, 10),
    maxRecordingMb: parsePositiveNumber(env.MAX_RECORDING_MB, 500),
    maxRecordingHours: parsePositiveNumber(env.MAX_RECORDING_HOURS, 3),
    maxLinkMb: parsePositiveNumber(env.MAX_LINK_MB, 200),
    maxLinkMinutes: parsePositiveNumber(env.MAX_LINK_MINUTES, 120),
    linkAllowedDomains: parseCsvList(env.LINK_ALLOWED_DOMAINS).filter((entry) =>
      entry.includes('.')
    ),
  };
}

/**
 * Returns a plain-language missing-key message naming the exact variable to set,
 * or null if the required keys are present (or MOCK_MODE=true).
 */
export function getMissingKeyMessage(
  config: AppConfig,
  opts: { needTranscription: boolean; needLlm: boolean }
): string | null {
  if (config.mockMode) return null;

  const missing: string[] = [];

  if (opts.needTranscription && config.transcriptionProvider !== 'mock') {
    if (!config.transcriptionApiKey) {
      missing.push('TRANSCRIPTION_API_KEY');
    }
  }

  if (opts.needLlm && config.llmProvider !== 'mock') {
    if (!config.geminiApiKey) {
      missing.push('GEMINI_API_KEY');
    }
  }

  if (missing.length === 0) return null;

  return `Missing ${missing.join(' and ')}. Add it in the AI Studio Secrets panel or your .env file (or set MOCK_MODE=true to test without keys).`;
}
