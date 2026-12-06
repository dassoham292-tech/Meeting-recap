import { GoogleGenAI } from '@google/genai';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { getMissingKeyMessage, type AppConfig } from './config.ts';
import type { DatabaseStore } from './db.ts';
import { createLlmProvider } from './providers/llm.ts';
import { createTranscriptionProvider, formatTimestamp } from './providers/transcription.ts';
import {
  TranscriptUtteranceSchema,
  type StoredSummaryContent,
  type TranscriptUtterance,
} from './schemas.ts';

const execFileAsync = promisify(execFile);
const REFUSAL_MESSAGE = "This link can't be used";

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Returns true ONLY if the IP address is a globally routable public IPv4 or IPv6 address.
 * Blocks loopback, private, link-local (169.254.169.254 metadata), CGNAT, multicast,
 * documentation, unspecified, and IPv4-mapped IPv6 addresses.
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(ip);
  if (version === 0) return false;

  if (version === 4) {
    const n = ipv4ToInt(ip);
    const blockedRanges: Array<[string, number]> = [
      ['0.0.0.0', 8],       // Current network / unspecified
      ['10.0.0.0', 8],      // Private RFC1918
      ['100.64.0.0', 10],   // Shared / CGNAT RFC6598
      ['127.0.0.0', 8],     // Loopback
      ['169.254.0.0', 16],  // Link-local & cloud metadata (169.254.169.254)
      ['172.16.0.0', 12],   // Private RFC1918
      ['192.0.0.0', 24],    // IETF protocol assignments
      ['192.0.2.0', 24],    // TEST-NET-1
      ['192.88.99.0', 24],  // 6to4 relay
      ['192.168.0.0', 16],  // Private RFC1918
      ['198.18.0.0', 15],   // Benchmarking
      ['198.51.100.0', 24], // TEST-NET-2
      ['203.0.113.0', 24],  // TEST-NET-3
      ['224.0.0.0', 4],     // Multicast
      ['240.0.0.0', 4],     // Reserved / Broadcast
    ];
    return !blockedRanges.some(([base, prefix]) => inCidr4(n, base, prefix));
  }

  // IPv6 checks
  if (ip === '::' || ip === '::1') return false;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) {
      return isPublicIpAddress(mapped);
    }
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPublicIpAddress(v4);
      }
    }
    return false;
  }

  // Expand first hextet for prefix checks
  const firstHextetHex = ip.split(':')[0] || '0';
  const firstHextet = parseInt(firstHextetHex, 16);
  if (!Number.isFinite(firstHextet)) return false;

  // fc00::/7 (Unique Local Addresses)
  if ((firstHextet & 0xfe00) === 0xfc00) return false;
  // fe80::/10 (Link-local)
  if ((firstHextet & 0xffc0) === 0xfe80) return false;
  // ff00::/8 (Multicast)
  if ((firstHextet & 0xff00) === 0xff00) return false;
  // 2001:db8::/32 (Documentation)
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return false;

  return true;
}

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultDnsResolver: DnsResolver = async (hostname) => {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((r) => ({ address: r.address }));
};

function matchesAllowedDomain(hostname: string, allowedDomains: string[]): boolean {
  if (allowedDomains.length === 0) return true;
  const host = hostname.toLowerCase();
  return allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Validates that a user-supplied URL is safe to fetch:
 * - Only http/https
 * - No username/password credentials
 * - Optional domain allowlist
 * - DNS resolves strictly to public IP addresses (never loopback/private/metadata)
 */
export async function validateSafePublicUrl(
  rawUrl: string,
  allowedDomains: string[] = [],
  resolver: DnsResolver = defaultDnsResolver
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(REFUSAL_MESSAGE);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(REFUSAL_MESSAGE);
  }

  if (parsed.username || parsed.password) {
    throw new Error(REFUSAL_MESSAGE);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error(REFUSAL_MESSAGE);
  }

  if (!matchesAllowedDomain(hostname, allowedDomains)) {
    throw new Error(REFUSAL_MESSAGE);
  }

  if (net.isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(REFUSAL_MESSAGE);
    }
    return parsed;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await resolver(hostname);
  } catch {
    throw new Error(REFUSAL_MESSAGE);
  }

  if (!resolved || resolved.length === 0) {
    throw new Error(REFUSAL_MESSAGE);
  }

  for (const entry of resolved) {
    if (!isPublicIpAddress(entry.address)) {
      throw new Error(REFUSAL_MESSAGE);
    }
  }

  return parsed;
}

/**
 * Fetches a URL safely by validating the initial URL and manually re-validating every HTTP redirect.
 */
async function safeFetchWithRedirectCheck(
  rawUrl: string,
  allowedDomains: string[],
  resolver: DnsResolver = defaultDnsResolver,
  maxRedirects: number = 5
): Promise<{ response: globalThis.Response; finalUrl: URL }> {
  let currentUrl = await validateSafePublicUrl(rawUrl, allowedDomains, resolver);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; MeetingRecap/1.0)',
        'accept-language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(REFUSAL_MESSAGE);
      }
      const nextRaw = new URL(location, currentUrl).toString();
      currentUrl = await validateSafePublicUrl(nextRaw, allowedDomains, resolver);
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }

  throw new Error(REFUSAL_MESSAGE);
}

function isYouTubeHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'youtube.com' ||
    h === 'www.youtube.com' ||
    h === 'm.youtube.com' ||
    h === 'youtu.be' ||
    h === 'music.youtube.com'
  );
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Attempts to extract public captions directly from YouTube before falling back to audio download.
 */
async function tryExtractYouTubeCaptions(
  safeUrl: URL,
  allowedDomains: string[],
  maxLinkMinutes: number
): Promise<{ title: string; utterances: TranscriptUtterance[] } | null> {
  if (!isYouTubeHost(safeUrl.hostname)) return null;

  try {
    const { response } = await safeFetchWithRedirectCheck(safeUrl.toString(), allowedDomains);
    if (!response.ok) return null;

    const html = await response.text();
    const marker = 'ytInitialPlayerResponse = ';
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) return null;

    // Extract JSON object balanced by braces
    const jsonStart = html.indexOf('{', startIdx + marker.length);
    if (jsonStart === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let jsonEnd = -1;
    for (let i = jsonStart; i < html.length; i++) {
      const ch = html[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            jsonEnd = i + 1;
            break;
          }
        }
      }
    }

    if (jsonEnd === -1) return null;

    const playerResp = JSON.parse(html.slice(jsonStart, jsonEnd)) as {
      videoDetails?: { title?: string; lengthSeconds?: string };
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
        };
      };
    };

    const lengthSeconds = Number(playerResp.videoDetails?.lengthSeconds || 0);
    if (lengthSeconds > maxLinkMinutes * 60) {
      throw new Error(
        `Video is longer than the ${maxLinkMinutes}-minute limit.`
      );
    }

    const tracks = playerResp.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    // Prefer manual English track, then any English track, then first available track
    const preferred =
      tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr') ??
      tracks.find((t) => t.languageCode?.startsWith('en')) ??
      tracks[0];

    if (!preferred?.baseUrl) return null;

    const { response: capRes } = await safeFetchWithRedirectCheck(
      preferred.baseUrl,
      allowedDomains
    );
    if (!capRes.ok) return null;

    const xml = await capRes.text();
    const utterances: TranscriptUtterance[] = [];
    const regex = /<text\s+start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(xml)) !== null) {
      const startSec = Number(match[1]);
      const line = decodeXmlEntities(match[2].replace(/<[^>]+>/g, ' '));
      if (line) {
        utterances.push({
          timestamp: formatTimestamp(Number.isFinite(startSec) ? startSec : 0),
          text: line,
        });
      }
    }

    if (utterances.length === 0) return null;

    return {
      title: playerResp.videoDetails?.title || 'Video Summary',
      utterances,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes('minute limit')) {
      throw err;
    }
    return null;
  }
}

async function hasYtDlp(): Promise<boolean> {
  try {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function downloadAudioWithYtDlp(
  safeUrl: URL,
  config: AppConfig,
  workDir: string
): Promise<{ audioPath: string; title: string }> {
  const available = await hasYtDlp();
  if (!available) {
    throw new Error(
      'No captions were available on this link and yt-dlp is not installed on this server. Use Record and share the tab instead.'
    );
  }

  const outputTemplate = path.join(workDir, 'audio.%(ext)s');
  const maxSeconds = config.maxLinkMinutes * 60;

  // Execute yt-dlp strictly as an argument list (no shell), disable generic extractor,
  // enforce duration & max file size, and pass `--` before the URL.
  const args = [
    '--no-playlist',
    '--ies',
    'default,-generic',
    '--max-filesize',
    `${config.maxLinkMb}M`,
    '--match-filter',
    `duration <= ${maxSeconds}`,
    '--no-progress',
    '-x',
    '--audio-format',
    'mp3',
    '-o',
    outputTemplate,
    '--print',
    'after_move:filepath',
    '--print',
    'title',
    '--',
    safeUrl.toString(),
  ];

  const { stdout } = await execFileAsync('yt-dlp', args, { timeout: 180_000 });
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const files = await fs.promises.readdir(workDir);
  const audioFile = files.find((f) => f.startsWith('audio.'));
  if (!audioFile) {
    throw new Error(
      'Could not download audio from this link (it may be private, region-locked, or exceed the size/length limit). Use Record and share the tab instead.'
    );
  }

  return {
    audioPath: path.join(workDir, audioFile),
    title: lines[0] || 'Video Summary',
  };
}

async function tryTranscribeYouTubeWithGemini(
  safeUrl: URL,
  config: AppConfig
): Promise<{ title: string; utterances: TranscriptUtterance[] } | null> {
  if (!isYouTubeHost(safeUrl.hostname)) return null;
  const geminiKey = config.geminiApiKey;
  if (!geminiKey) return null;

  try {
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [
        { fileData: { fileUri: safeUrl.toString() } },
        'Extract the video title and a faithful timestamped transcript of the spoken words in this video. Return ONLY valid JSON matching: {"title": "Video title", "utterances": [{"timestamp": "MM:SS", "speaker": "", "text": "spoken line"}]}. Do not invent dialogue.',
      ],
      config: {
        responseMimeType: 'application/json',
        temperature: 0,
      },
    });
    const raw = (response.text || '').trim();
    if (!raw) return null;

    const schema = z.object({
      title: z.string().optional().default('Video Summary'),
      utterances: z.array(TranscriptUtteranceSchema),
    });
    const parsed = schema.parse(JSON.parse(raw));
    if (parsed.utterances.length === 0) return null;
    return {
      title: parsed.title || 'Video Summary',
      utterances: parsed.utterances,
    };
  } catch {
    return null;
  }
}

export async function processLinkSummary(
  db: DatabaseStore,
  config: AppConfig,
  userId: string,
  rawUrl: string
): Promise<{ resultId: string; title: string }> {
  // 1. Validate URL safety (SSRF protection) BEFORE doing any network call
  const safeUrl = await validateSafePublicUrl(rawUrl, config.linkAllowedDomains);

  // 2. If MOCK_MODE=true, return a complete mock link summary immediately after SSRF check
  if (config.mockMode) {
    const transcription = createTranscriptionProvider(config);
    const llm = createLlmProvider(config);
    const mockTranscript = await transcription.transcribeFile('');
    const llmOut = await llm.summarise(
      mockTranscript,
      'link',
      `Summary for ${safeUrl.hostname}`
    );
    if (llmOut.kind !== 'link') throw new Error('Unexpected mock summary kind.');

    const content: StoredSummaryContent = {
      kind: 'link',
      title: llmOut.data.title,
      overview: llmOut.data.overview,
      summary: llmOut.data.summary,
      key_points: llmOut.data.key_points,
      decisions: [],
      key_takeaways: llmOut.data.key_takeaways.map((t, idx) => ({
        id: `take_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`,
        text: t.text,
        quote: t.quote || '',
        speaker: t.speaker || '',
        timestamp: t.timestamp || '',
        checked: true,
      })),
      action_items: llmOut.data.action_items || [],
      open_questions: llmOut.data.open_questions || [],
      transcript: mockTranscript,
      source_url: safeUrl.toString(),
    };

    const resultId = crypto.randomUUID();
    await db.createResult({
      id: resultId,
      user_id: userId,
      recording_id: null,
      kind: 'link',
      title: content.title,
      source_url: safeUrl.toString(),
      content,
    });
    return { resultId, title: content.title };
  }

  // 3. Try existing captions/transcript first (only needs LLM key)
  const captionResult = await tryExtractYouTubeCaptions(
    safeUrl,
    config.linkAllowedDomains,
    config.maxLinkMinutes
  );

  let utterances: TranscriptUtterance[] = [];
  let titleHint = '';

  if (captionResult) {
    const missingLlm = getMissingKeyMessage(config, { needTranscription: false, needLlm: true });
    if (missingLlm) throw new Error(missingLlm);
    utterances = captionResult.utterances;
    titleHint = captionResult.title;
  } else {
    const ytDlpAvailable = await hasYtDlp();
    if (!ytDlpAvailable && isYouTubeHost(safeUrl.hostname)) {
      const missingLlm = getMissingKeyMessage(config, { needTranscription: false, needLlm: true });
      if (missingLlm) throw new Error(missingLlm);

      const geminiYt = await tryTranscribeYouTubeWithGemini(safeUrl, config);
      if (geminiYt) {
        utterances = geminiYt.utterances;
        titleHint = geminiYt.title;
      }
    }

    if (utterances.length === 0) {
      // 4. Fallback: download audio via yt-dlp and transcribe
      const missingBoth = getMissingKeyMessage(config, { needTranscription: true, needLlm: true });
      if (missingBoth) throw new Error(missingBoth);

      const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mr-link-'));
      try {
        const downloaded = await downloadAudioWithYtDlp(safeUrl, config, workDir);
        titleHint = downloaded.title;
        const transcriptionProvider = createTranscriptionProvider(config);
        utterances = await transcriptionProvider.transcribeFile(downloaded.audioPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('Use Record and share the tab instead')) {
          throw err;
        }
        throw new Error(
          `Could not process this link (${msg}). Public YouTube videos usually work; private, login-only, or Instagram links often fail. Use Record and share the tab instead.`
        );
      } finally {
        if (!config.keepAudio) {
          await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
  }

  if (utterances.length === 0) {
    throw new Error(
      'No transcript or spoken audio could be extracted from this link. Use Record and share the tab instead.'
    );
  }

  const llmProvider = createLlmProvider(config);
  const llmOut = await llmProvider.summarise(utterances, 'link', titleHint);
  if (llmOut.kind !== 'link') {
    throw new Error('Unexpected summary format returned for link.');
  }

  const content: StoredSummaryContent = {
    kind: 'link',
    title: llmOut.data.title,
    overview: llmOut.data.overview,
    summary: llmOut.data.summary,
    key_points: llmOut.data.key_points,
    decisions: [],
    key_takeaways: llmOut.data.key_takeaways.map((t, idx) => ({
      id: `take_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`,
      text: t.text,
      quote: t.quote || '',
      speaker: t.speaker || '',
      timestamp: t.timestamp || '',
      checked: true,
    })),
    action_items: llmOut.data.action_items || [],
    open_questions: llmOut.data.open_questions || [],
    transcript: utterances,
    source_url: safeUrl.toString(),
  };

  const resultId = crypto.randomUUID();
  await db.createResult({
    id: resultId,
    user_id: userId,
    recording_id: null,
    kind: 'link',
    title: content.title,
    source_url: safeUrl.toString(),
    content,
  });

  return { resultId, title: content.title };
}
