import { GoogleGenAI } from '@google/genai';
import type { AppConfig } from '../config.ts';
import {
  LinkSummaryLlmSchema,
  RecordingSummaryLlmSchema,
  type LinkSummaryLlm,
  type RecordingSummaryLlm,
  type TranscriptUtterance,
} from '../schemas.ts';

export type LlmOutput =
  | { kind: 'recording'; data: RecordingSummaryLlm }
  | { kind: 'link'; data: LinkSummaryLlm };

export interface LlmProvider {
  readonly name: string;
  summarise(
    transcript: TranscriptUtterance[],
    kind: 'recording' | 'link',
    titleHint?: string
  ): Promise<LlmOutput>;
}

export function formatTranscriptForPrompt(transcript: TranscriptUtterance[]): string {
  if (transcript.length === 0) return '(empty transcript)';
  return transcript
    .map((u) => {
      const meta = [u.timestamp, u.speaker].filter(Boolean).join(' · ');
      return meta ? `[${meta}] ${u.text}` : u.text;
    })
    .join('\n');
}

export function buildSummaryPrompt(
  transcript: TranscriptUtterance[],
  kind: 'recording' | 'link',
  titleHint?: string
): string {
  const formattedTranscript = formatTranscriptForPrompt(transcript);

  if (kind === 'link') {
    return `You are summarising a video transcript. Return ONLY valid JSON matching the exact schema below—no markdown fences, no commentary.

Rules:
1. Do NOT output a "decisions" field. Use "key_takeaways" instead.
2. Every quote in "key_takeaways" must be copied verbatim from the transcript below (never invent quotes).
3. Keep "overview" to 2 or 3 clear sentences.
4. Keep "summary" concise and accurate to what is actually in the transcript.

Required JSON schema:
{
  "title": "Short descriptive title",
  "overview": "2 to 3 sentences.",
  "summary": "Paragraph summary.",
  "key_points": ["point 1", "point 2"],
  "key_takeaways": [
    {
      "text": "Clear takeaway statement",
      "quote": "Exact verbatim quote from transcript if available",
      "speaker": "Speaker name if present, else empty string",
      "timestamp": "Timestamp if present, else empty string"
    }
  ],
  "action_items": [{"text": "Optional follow-up", "owner": ""}],
  "open_questions": ["Unresolved question if any"]
}

${titleHint ? `Video title hint: ${titleHint}\n` : ''}Transcript:
${formattedTranscript}`;
  }

  return `You are extracting final agreed decisions and a summary from a meeting transcript. Return ONLY valid JSON matching the exact schema below—no markdown fences, no commentary.

Strict rules for trustworthy decisions:
1. A decision is final ONLY if the group clearly agreed on it. Suggestions, "maybe", brainstorms, and unresolved debates MUST go into "open_questions", NEVER into "decisions".
2. If a point was agreed or proposed earlier and then reversed or changed later in the transcript, use ONLY the later final position.
3. Every item in "decisions" MUST include an exact verbatim "quote" copied directly from the transcript supporting that decision, along with "speaker" and "timestamp" if present. Never invent quotes or decisions.
4. Keep "overview" to 2 or 3 plain sentences.

Required JSON schema:
{
  "title": "Short descriptive meeting title",
  "overview": "2 to 3 sentences.",
  "summary": "Paragraph summary of the discussion.",
  "key_points": ["point 1", "point 2"],
  "decisions": [
    {
      "text": "Clear statement of the final agreed decision",
      "quote": "Exact verbatim supporting line from the transcript",
      "speaker": "Speaker label if available, else empty string",
      "timestamp": "Timestamp if available, else empty string"
    }
  ],
  "action_items": [
    {
      "text": "Action item description",
      "owner": "Person responsible if stated, else empty string"
    }
  ],
  "open_questions": ["Question or tentative idea discussed without final agreement"]
}

Transcript:
${formattedTranscript}`;
}

/**
 * Parses raw LLM text (stripping optional markdown JSON fences) and validates it strictly
 * against the Zod schema for the given kind.
 */
export function parseAndValidateLlmResponse(
  rawText: string,
  kind: 'recording' | 'link'
): LlmOutput {
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }

  const parsed = JSON.parse(cleaned) as unknown;
  if (kind === 'link') {
    const validated = LinkSummaryLlmSchema.parse(parsed);
    return { kind: 'link', data: validated };
  }
  const validated = RecordingSummaryLlmSchema.parse(parsed);
  return { kind: 'recording', data: validated };
}

/**
 * Helper that runs an LLM call and retries ONCE if JSON parsing or Zod schema validation fails.
 */
async function callWithOneRetry(
  invoke: (prompt: string) => Promise<string>,
  initialPrompt: string,
  kind: 'recording' | 'link'
): Promise<LlmOutput> {
  const firstRaw = await invoke(initialPrompt);
  try {
    return parseAndValidateLlmResponse(firstRaw, kind);
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${initialPrompt}

Your previous response was not valid JSON matching the required schema.
Validation error: ${errMsg}

Return ONLY valid raw JSON matching the schema, with no markdown fences or extra text.`;
    const secondRaw = await invoke(retryPrompt);
    try {
      return parseAndValidateLlmResponse(secondRaw, kind);
    } catch (secondErr) {
      const secondMsg = secondErr instanceof Error ? secondErr.message : String(secondErr);
      throw new Error(`Summary output could not be validated after retry: ${secondMsg}`);
    }
  }
}

export class GeminiLlmProvider implements LlmProvider {
  readonly name = 'gemini';
  private ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async summarise(
    transcript: TranscriptUtterance[],
    kind: 'recording' | 'link',
    titleHint?: string
  ): Promise<LlmOutput> {
    const prompt = buildSummaryPrompt(transcript, kind, titleHint);
    return callWithOneRetry(
      async (promptText) => {
        const response = await this.ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: promptText,
          config: {
            responseMimeType: 'application/json',
            temperature: 0,
          },
        });
        const text = response.text;
        if (!text) {
          throw new Error('Gemini API returned an empty response.');
        }
        return text;
      },
      prompt,
      kind
    );
  }
}

export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock';

  async summarise(
    transcript: TranscriptUtterance[],
    kind: 'recording' | 'link',
    titleHint?: string
  ): Promise<LlmOutput> {
    if (kind === 'link') {
      const firstUtterance = transcript[0];
      const secondUtterance = transcript[1] ?? firstUtterance;
      const thirdUtterance = transcript[2] ?? firstUtterance;
      return {
        kind: 'link',
        data: LinkSummaryLlmSchema.parse({
          title: titleHint || 'Video Summary (Mock Mode)',
          overview:
            'This video outlines practical engineering trade-offs, core timeline adjustments, and concrete delivery checkpoints. It highlights how teams validate readiness before shipping.',
          summary:
            'The presenter walks through schedule adjustments based on quality assurance findings, explains why scope caps protect reliability, and outlines near-term ownership for follow-up tasks.',
          key_points: [
            'Schedule buffer added to protect billing edge-case testing.',
            'Starter tier export cap kept fixed at 100 exports per month.',
            'Optional Q4 enhancements deferred until core scope ships.',
          ],
          key_takeaways: [
            {
              text: 'Adding one week for QA prevents rushed billing regressions at launch.',
              quote: secondUtterance?.text || 'QA still needs an extra week for billing edge cases.',
              speaker: secondUtterance?.speaker || '',
              timestamp: secondUtterance?.timestamp || '00:29',
            },
            {
              text: 'Explicit usage caps keep initial release supportable.',
              quote:
                thirdUtterance?.text ||
                'Keep the starter tier capped at 100 exports per month.',
              speaker: thirdUtterance?.speaker || '',
              timestamp: thirdUtterance?.timestamp || '01:35',
            },
          ],
          action_items: [],
          open_questions: ['Whether weekly email digests should be scoped for Q4.'],
        }),
      };
    }

    const launchUtterance = transcript.find((u) => u.text.includes('May 19')) ?? transcript[2];
    const capUtterance = transcript.find((u) => u.text.includes('100 exports')) ?? transcript[4];

    return {
      kind: 'recording',
      data: RecordingSummaryLlmSchema.parse({
        title: titleHint || 'Q3 Release & Scope Review',
        overview:
          'The group reviewed the Q3 launch timeline and usage limits for the starter tier. After discussing QA capacity, the team moved the public launch to May 19 and locked the starter tier export cap.',
        summary:
          'Although May 12 was initially proposed for the public launch, QA flagged that billing edge cases need another full week of testing. The group reversed the earlier target and agreed on May 19. They also confirmed the starter export limit while leaving Q4 email digests unscheduled.',
        key_points: [
          'May 12 initial launch target was replaced by May 19 to give QA a full testing week.',
          'Starter tier export limit was confirmed at 100 exports per month.',
          'Weekly email digests were mentioned as a possible Q4 addition without commitment.',
        ],
        decisions: [
          {
            text: 'Set the public launch date to May 19.',
            quote:
              launchUtterance?.text ||
              'Actually, let us move the public launch to May 19 so QA has the full week. Everyone good with May 19? Agreed, May 19 is final.',
            speaker: launchUtterance?.speaker || 'Speaker A',
            timestamp: launchUtterance?.timestamp || '00:47',
          },
          {
            text: 'Keep the starter tier capped at 100 exports per month.',
            quote:
              capUtterance?.text ||
              'We also agreed to keep the starter tier capped at 100 exports per month. Let us lock that limit in.',
            speaker: capUtterance?.speaker || 'Speaker B',
            timestamp: capUtterance?.timestamp || '01:35',
          },
        ],
        action_items: [
          { text: 'Publish the migration checklist by Thursday', owner: 'Maya' },
          { text: 'Send the updated status note to support', owner: 'Devon' },
        ],
        open_questions: [
          'Should weekly email digests be added to the Q4 roadmap?',
        ],
      }),
    };
  }
}

export function createLlmProvider(config: AppConfig): LlmProvider {
  if (config.mockMode || config.llmProvider === 'mock') {
    return new MockLlmProvider();
  }
  return new GeminiLlmProvider(config.geminiApiKey);
}
