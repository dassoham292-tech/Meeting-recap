import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getMissingKeyMessage, type AppConfig } from './config.ts';
import type { DatabaseStore } from './db.ts';
import { createLlmProvider } from './providers/llm.ts';
import { createTranscriptionProvider } from './providers/transcription.ts';
import type { StoredSummaryContent, TranscriptUtterance } from './schemas.ts';

const execFileAsync = promisify(execFile);

const MAX_PROVIDER_SINGLE_FILE_BYTES = 180 * 1024 * 1024; // 180 MB safe split threshold

/**
 * Validates uploaded audio chunk bytes on the server (never trusting browser MIME alone).
 * Chunk 0 must begin with a recognized audio container signature (WebM/EBML, Ogg, WAV, MP4, MP3).
 * Subsequent chunks must not begin with HTML/script/executable headers.
 */
export function validateAudioChunkBuffer(
  buffer: Buffer,
  seq: number,
  contentType?: string
): { valid: true } | { valid: false; reason: string } {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, reason: 'Audio chunk is empty.' };
  }

  // Reject disguised HTML, XML, JSON, scripts, or Windows/ELF binaries at any sequence number
  const headText = buffer.subarray(0, Math.min(32, buffer.length)).toString('utf8').trimStart();
  if (
    headText.startsWith('<!DOCTYPE') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('#!')
  ) {
    return { valid: false, reason: 'Uploaded file type is not valid audio.' };
  }
  if (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    return { valid: false, reason: 'Executable payloads are not allowed.' };
  }
  if (buffer.length >= 4 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
    return { valid: false, reason: 'Executable payloads are not allowed.' };
  }

  if (seq === 0) {
    const isWebm =
      buffer.length >= 4 &&
      buffer[0] === 0x1a &&
      buffer[1] === 0x45 &&
      buffer[2] === 0xdf &&
      buffer[3] === 0xa3;
    const isOgg = buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS';
    const isRiff = buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'RIFF';
    const isMp4 = buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
    const isId3 = buffer.length >= 3 && buffer.subarray(0, 3).toString('ascii') === 'ID3';
    const isMp3Sync = buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;

    if (!isWebm && !isOgg && !isRiff && !isMp4 && !isId3 && !isMp3Sync) {
      return {
        valid: false,
        reason: 'Initial recording chunk must be a valid WebM/Opus or supported audio stream.',
      };
    }
  } else if (contentType) {
    const lower = contentType.toLowerCase();
    const allowedMime =
      lower.includes('audio/') ||
      lower.includes('video/webm') ||
      lower.includes('application/octet-stream');
    if (!allowedMime) {
      return { valid: false, reason: 'Unsupported chunk content type.' };
    }
  }

  return { valid: true };
}

export function getRecordingChunkDir(uploadDir: string, recordingId: string): string {
  const safeId = path.basename(recordingId);
  const base = path.resolve(uploadDir);
  const resolved = path.resolve(base, safeId);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('Invalid recording storage path.');
  }
  return resolved;
}

export function getChunkFilePath(chunkDir: string, seq: number): string {
  return path.join(chunkDir, `chunk_${String(seq).padStart(6, '0')}.bin`);
}

/**
 * Joins numbered chunk files (`chunk_000000.bin`, `chunk_000001.bin`, ...) in ascending
 * sequence order into one continuous audio file.
 */
export async function joinChunksInOrder(
  chunkDir: string,
  outputPath: string
): Promise<{ joinedPath: string; totalBytes: number; chunkFiles: string[] }> {
  const entries = await fs.promises.readdir(chunkDir);
  const parsed = entries
    .map((name) => {
      const m = /^chunk_(\d+)\.bin$/.exec(name);
      return m ? { name, seq: Number(m[1]) } : null;
    })
    .filter((x): x is { name: string; seq: number } => x !== null)
    .sort((a, b) => a.seq - b.seq);

  if (parsed.length === 0) {
    throw new Error('No audio chunks were uploaded for this recording.');
  }

  const outStream = fs.createWriteStream(outputPath);
  let totalBytes = 0;

  try {
    for (const item of parsed) {
      const chunkPath = path.join(chunkDir, item.name);
      const data = await fs.promises.readFile(chunkPath);
      totalBytes += data.length;
      await new Promise<void>((resolve, reject) => {
        outStream.write(data, (err) => (err ? reject(err) : resolve()));
      });
    }
    await new Promise<void>((resolve, reject) => {
      outStream.end(() => resolve());
      outStream.on('error', reject);
    });
  } catch (err) {
    outStream.destroy();
    throw err;
  }

  return {
    joinedPath: outputPath,
    totalBytes,
    chunkFiles: parsed.map((p) => p.name),
  };
}

/**
 * Probes audio duration via ffprobe if installed. Returns null if unavailable.
 */
export async function probeDurationSeconds(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15_000 }
    );
    const val = Number(stdout.trim());
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
  } catch {
    return null;
  }
}

/**
 * Splits oversized audio files into 30-minute segments using ffmpeg so long recordings
 * fit safely within provider upload limits.
 */
export async function splitAudioIfNeeded(
  joinedPath: string,
  workDir: string,
  maxBytes: number = MAX_PROVIDER_SINGLE_FILE_BYTES
): Promise<Array<{ path: string; offsetSeconds: number }>> {
  const stat = await fs.promises.stat(joinedPath);
  if (stat.size <= maxBytes) {
    return [{ path: joinedPath, offsetSeconds: 0 }];
  }

  const segmentSeconds = 1800; // 30 minutes per piece
  const pattern = path.join(workDir, 'part_%03d.webm');
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      joinedPath,
      '-f',
      'segment',
      '-segment_time',
      String(segmentSeconds),
      '-c',
      'copy',
      pattern,
    ],
    { timeout: 120_000 }
  );

  const files = (await fs.promises.readdir(workDir))
    .filter((f) => /^part_\d+\.webm$/.test(f))
    .sort();

  if (files.length === 0) {
    return [{ path: joinedPath, offsetSeconds: 0 }];
  }

  return files.map((file, idx) => ({
    path: path.join(workDir, file),
    offsetSeconds: idx * segmentSeconds,
  }));
}

export async function removeRecordingAudioFiles(uploadDir: string, recordingId: string): Promise<void> {
  const dir = getRecordingChunkDir(uploadDir, recordingId);
  await fs.promises.rm(dir, { recursive: true, force: true });
}

/**
 * Full processing pipeline for a completed or retried recording:
 * join chunks -> transcribe (splitting long files if needed) -> summarise -> save -> cleanup.
 * Keeps chunks intact on failure so the user can retry without re-recording.
 */
export async function processRecordingPipeline(
  db: DatabaseStore,
  config: AppConfig,
  recordingId: string,
  userId: string
): Promise<string> {
  const missingMsg = getMissingKeyMessage(config, { needTranscription: true, needLlm: true });
  if (missingMsg) {
    await db.updateRecording(recordingId, userId, {
      status: 'failed',
      processing_step: 'failed',
      error_message: missingMsg,
    });
    throw new Error(missingMsg);
  }

  const chunkDir = getRecordingChunkDir(config.uploadDir, recordingId);
  const joinedPath = path.join(chunkDir, 'joined.webm');

  try {
    await db.updateRecording(recordingId, userId, {
      status: 'processing',
      processing_step: 'joining',
      error_message: null,
    });

    const { totalBytes } = await joinChunksInOrder(chunkDir, joinedPath);
    const probedDuration = config.mockMode ? null : await probeDurationSeconds(joinedPath);

    await db.updateRecording(recordingId, userId, {
      processing_step: 'transcribing',
      total_bytes: totalBytes,
      ...(probedDuration !== null ? { duration_seconds: probedDuration } : {}),
    });

    const transcriptionProvider = createTranscriptionProvider(config);
    const parts = config.mockMode
      ? [{ path: joinedPath, offsetSeconds: 0 }]
      : await splitAudioIfNeeded(joinedPath, chunkDir);

    const allUtterances: TranscriptUtterance[] = [];
    for (const part of parts) {
      const partUtterances = await transcriptionProvider.transcribeFile(part.path, {
        offsetSeconds: part.offsetSeconds,
      });
      allUtterances.push(...partUtterances);
    }

    if (allUtterances.length === 0) {
      throw new Error('No speech was detected in the recording.');
    }

    await db.updateRecording(recordingId, userId, {
      processing_step: 'summarising',
    });

    const llmProvider = createLlmProvider(config);
    const llmResult = await llmProvider.summarise(allUtterances, 'recording');
    if (llmResult.kind !== 'recording') {
      throw new Error('Unexpected summary format returned for recording.');
    }

    const content: StoredSummaryContent = {
      kind: 'recording',
      title: llmResult.data.title,
      overview: llmResult.data.overview,
      summary: llmResult.data.summary,
      key_points: llmResult.data.key_points,
      decisions: llmResult.data.decisions.map((d, idx) => ({
        id: `dec_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`,
        text: d.text,
        quote: d.quote,
        speaker: d.speaker || '',
        timestamp: d.timestamp || '',
        checked: true,
      })),
      key_takeaways: [],
      action_items: llmResult.data.action_items,
      open_questions: llmResult.data.open_questions,
      transcript: allUtterances,
    };

    const resultId = crypto.randomUUID();
    await db.createResult({
      id: resultId,
      user_id: userId,
      recording_id: recordingId,
      kind: 'recording',
      title: content.title,
      source_url: null,
      content,
    });

    await db.updateRecording(recordingId, userId, {
      status: 'done',
      processing_step: 'done',
      error_message: null,
    });

    if (!config.keepAudio) {
      await removeRecordingAudioFiles(config.uploadDir, recordingId);
    }

    return resultId;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Recording processing failed.';
    await db.updateRecording(recordingId, userId, {
      status: 'failed',
      processing_step: 'failed',
      error_message: message,
    });
    // Clean only temporary joined/part files if they exist, keeping original chunks for retry
    await fs.promises.rm(joinedPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Deletes leftover audio chunks for abandoned or failed recordings older than 24 hours.
 */
export async function cleanupAbandonedAudio(db: DatabaseStore, config: AppConfig): Promise<number> {
  const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const stale = await db.listStaleAudioRecordings(cutoffIso);
  let removedCount = 0;

  for (const rec of stale) {
    const dir = getRecordingChunkDir(config.uploadDir, rec.id);
    if (fs.existsSync(dir)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      removedCount += 1;
    }
    if (rec.status === 'recording') {
      await db.updateRecording(rec.id, rec.user_id, {
        status: 'failed',
        processing_step: 'failed',
        error_message: 'Recording expired after 24 hours of inactivity.',
      });
    }
  }

  return removedCount;
}
