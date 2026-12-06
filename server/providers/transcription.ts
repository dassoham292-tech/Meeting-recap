import fs from 'node:fs';
import type { AppConfig } from '../config.ts';
import type { TranscriptUtterance } from '../schemas.ts';

export interface TranscriptionProvider {
  readonly name: string;
  transcribeFile(filePath: string, opts?: { offsetSeconds?: number }): Promise<TranscriptUtterance[]>;
  /**
   * Section C (future): live streaming transcription interface.
   * Kept as a stub so live chunk streaming can be plugged in later without
   * changing the recording upload pipeline.
   */
  transcribeStream(): AsyncIterable<TranscriptUtterance>;
}

export function formatTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export class AssemblyAITranscriptionProvider implements TranscriptionProvider {
  readonly name = 'assemblyai';

  constructor(private readonly apiKey: string) {}

  async transcribeFile(
    filePath: string,
    opts?: { offsetSeconds?: number }
  ): Promise<TranscriptUtterance[]> {
    const offset = opts?.offsetSeconds ?? 0;
    const audioBuffer = await fs.promises.readFile(filePath);

    // 1. Upload local audio file to AssemblyAI
    const uploadRes = await fetch('https://api.assemblyai.com/v2/upload', {
      method: 'POST',
      headers: {
        authorization: this.apiKey,
        'content-type': 'application/octet-stream',
      },
      body: audioBuffer,
    });

    if (!uploadRes.ok) {
      const detail = await uploadRes.text().catch(() => '');
      throw new Error(`Transcription upload failed (${uploadRes.status}): ${detail || 'Unknown error'}`);
    }

    const uploadData = (await uploadRes.json()) as { upload_url?: string };
    if (!uploadData.upload_url) {
      throw new Error('Transcription upload did not return an upload URL.');
    }

    // 2. Request transcription with speaker diarization enabled
    const createRes = await fetch('https://api.assemblyai.com/v2/transcript', {
      method: 'POST',
      headers: {
        authorization: this.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        audio_url: uploadData.upload_url,
        speaker_labels: true,
      }),
    });

    if (!createRes.ok) {
      const detail = await createRes.text().catch(() => '');
      throw new Error(`Transcription request failed (${createRes.status}): ${detail || 'Unknown error'}`);
    }

    const created = (await createRes.json()) as { id?: string };
    if (!created.id) {
      throw new Error('Transcription service did not return a job ID.');
    }

    // 3. Poll until completed or failed (timeout after 15 minutes)
    const deadline = Date.now() + 15 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));

      const pollRes = await fetch(`https://api.assemblyai.com/v2/transcript/${created.id}`, {
        headers: { authorization: this.apiKey },
      });

      if (!pollRes.ok) {
        throw new Error(`Failed to check transcription status (${pollRes.status}).`);
      }

      const pollData = (await pollRes.json()) as {
        status: string;
        error?: string;
        text?: string;
        utterances?: Array<{ speaker?: string; start?: number; text?: string }>;
      };

      if (pollData.status === 'error') {
        throw new Error(pollData.error || 'Transcription failed on provider.');
      }

      if (pollData.status === 'completed') {
        if (Array.isArray(pollData.utterances) && pollData.utterances.length > 0) {
          return pollData.utterances
            .filter((u) => (u.text || '').trim().length > 0)
            .map((u) => ({
              speaker: u.speaker ? `Speaker ${u.speaker}` : 'Speaker',
              timestamp: formatTimestamp(offset + Math.floor((u.start ?? 0) / 1000)),
              text: String(u.text).trim(),
            }));
        }
        const fallbackText = (pollData.text || '').trim();
        if (!fallbackText) return [];
        return [
          {
            speaker: 'Speaker A',
            timestamp: formatTimestamp(offset),
            text: fallbackText,
          },
        ];
      }
    }

    throw new Error('Transcription timed out while waiting for the provider.');
  }

  async *transcribeStream(): AsyncIterable<TranscriptUtterance> {
    throw new Error('Live streaming transcription (Section C) is not implemented yet.');
  }
}

export class MockTranscriptionProvider implements TranscriptionProvider {
  readonly name = 'mock';

  async transcribeFile(
    _filePath: string,
    opts?: { offsetSeconds?: number }
  ): Promise<TranscriptUtterance[]> {
    const offset = opts?.offsetSeconds ?? 0;
    return [
      {
        speaker: 'Speaker A',
        timestamp: formatTimestamp(offset + 8),
        text: 'Let us confirm the Q3 release schedule. Initially we floated May 12 for the public launch.',
      },
      {
        speaker: 'Speaker B',
        timestamp: formatTimestamp(offset + 29),
        text: 'QA still needs an extra week for billing edge cases, so May 12 feels tight.',
      },
      {
        speaker: 'Speaker A',
        timestamp: formatTimestamp(offset + 47),
        text: 'Good point. Actually, let us move the public launch to May 19 so QA has the full week. Everyone good with May 19? Agreed, May 19 is final.',
      },
      {
        speaker: 'Speaker C',
        timestamp: formatTimestamp(offset + 74),
        text: 'Maybe we could also add weekly email digests in Q4, though we have not scoped that yet.',
      },
      {
        speaker: 'Speaker B',
        timestamp: formatTimestamp(offset + 95),
        text: 'We also agreed to keep the starter tier capped at 100 exports per month. Let us lock that limit in.',
      },
      {
        speaker: 'Speaker A',
        timestamp: formatTimestamp(offset + 118),
        text: 'Maya will publish the migration checklist by Thursday, and Devon will send the updated status note to support.',
      },
    ];
  }

  async *transcribeStream(): AsyncIterable<TranscriptUtterance> {
    yield {
      speaker: 'Speaker A',
      timestamp: '00:00',
      text: 'Mock live stream utterance.',
    };
  }
}

export function createTranscriptionProvider(config: AppConfig): TranscriptionProvider {
  if (config.mockMode || config.transcriptionProvider === 'mock') {
    return new MockTranscriptionProvider();
  }
  if (config.transcriptionProvider === 'assemblyai') {
    return new AssemblyAITranscriptionProvider(config.transcriptionApiKey);
  }
  throw new Error(`Unsupported TRANSCRIPTION_PROVIDER: ${config.transcriptionProvider}`);
}
