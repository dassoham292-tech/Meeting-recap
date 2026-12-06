import { z } from 'zod';

export const SignUpRequestSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.'),
  password: z
    .string()
    .min(10, 'Password must be at least 10 characters long.')
    .max(200, 'Password is too long.'),
});

export const SignInRequestSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.'),
  password: z.string().min(1, 'Password is required.').max(200),
});

export const LinkSummaryRequestSchema = z.object({
  url: z.string().trim().min(1, 'Please paste a video link.').max(2048, 'Link is too long.'),
});

export const TranscriptUtteranceSchema = z.object({
  speaker: z.string().optional(),
  timestamp: z.string().optional(),
  text: z.string().min(1),
});

export type TranscriptUtterance = z.infer<typeof TranscriptUtteranceSchema>;

export const DecisionItemSchema = z.object({
  id: z.string().min(1).optional(),
  text: z.string().min(1),
  quote: z.string().min(1),
  speaker: z.string().optional().default(''),
  timestamp: z.string().optional().default(''),
  checked: z.boolean().optional().default(true),
});

export type DecisionItem = z.infer<typeof DecisionItemSchema>;

export const TakeawayItemSchema = z.object({
  id: z.string().min(1).optional(),
  text: z.string().min(1),
  quote: z.string().optional().default(''),
  speaker: z.string().optional().default(''),
  timestamp: z.string().optional().default(''),
  checked: z.boolean().optional().default(true),
});

export type TakeawayItem = z.infer<typeof TakeawayItemSchema>;

export const ActionItemSchema = z.object({
  text: z.string().min(1),
  owner: z.string().optional().default(''),
});

export type ActionItem = z.infer<typeof ActionItemSchema>;

/**
 * Strict schema validated on every LLM response for meeting recordings.
 */
export const RecordingSummaryLlmSchema = z.object({
  title: z.string().min(1),
  overview: z.string().min(1),
  summary: z.string().min(1),
  key_points: z.array(z.string().min(1)),
  decisions: z.array(
    z.object({
      text: z.string().min(1),
      quote: z.string().min(1),
      speaker: z.string().optional().default(''),
      timestamp: z.string().optional().default(''),
    })
  ),
  action_items: z.array(ActionItemSchema),
  open_questions: z.array(z.string().min(1)),
});

export type RecordingSummaryLlm = z.infer<typeof RecordingSummaryLlmSchema>;

/**
 * Strict schema validated on every LLM response for video links.
 * Link summaries use key_takeaways instead of decisions.
 */
export const LinkSummaryLlmSchema = z.object({
  title: z.string().min(1),
  overview: z.string().min(1),
  summary: z.string().min(1),
  key_points: z.array(z.string().min(1)),
  key_takeaways: z.array(
    z.object({
      text: z.string().min(1),
      quote: z.string().optional().default(''),
      speaker: z.string().optional().default(''),
      timestamp: z.string().optional().default(''),
    })
  ),
  action_items: z.array(ActionItemSchema).optional().default([]),
  open_questions: z.array(z.string().min(1)).optional().default([]),
});

export type LinkSummaryLlm = z.infer<typeof LinkSummaryLlmSchema>;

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

export const UpdateDecisionsRequestSchema = z.object({
  decisions: z.array(DecisionItemSchema).optional(),
  key_takeaways: z.array(TakeawayItemSchema).optional(),
});
