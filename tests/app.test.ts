import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { getMissingKeyMessage, loadConfig, type AppConfig } from '../server/config.ts';
import { createDatabaseStore, type DatabaseStore } from '../server/db.ts';
import { createApp } from '../server/app.ts';
import { isPublicIpAddress, validateSafePublicUrl } from '../server/links.ts';
import { joinChunksInOrder, validateAudioChunkBuffer } from '../server/pipeline.ts';
import { parseAndValidateLlmResponse } from '../server/providers/llm.ts';
import { evaluateSilenceState } from '../src/utils/audioSilence.ts';

function makeWebmChunk(extraBytes: number = 64): Buffer {
  // Valid WebM / EBML magic header followed by dummy bytes
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  return Buffer.concat([header, Buffer.alloc(extraBytes, 0xaa)]);
}

async function startTestServer(db: DatabaseStore, config: AppConfig) {
  const app = createApp(db, config);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie');
  if (!raw) return '';
  return raw.split(';')[0];
}

describe('Meeting Recap unit & integration tests', () => {
  test('JSON parsing and strict schema validation for recording and link summaries', () => {
    const validRecordingRaw = JSON.stringify({
      title: 'Sprint Review',
      overview: 'The team reviewed Q3 goals. Launch was confirmed for May 19.',
      summary: 'After reviewing QA findings, the team moved launch to May 19.',
      key_points: ['Launch moved to May 19'],
      decisions: [
        {
          text: 'Launch on May 19',
          quote: 'Agreed, May 19 is final.',
          speaker: 'Speaker A',
          timestamp: '00:47',
        },
      ],
      action_items: [{ text: 'Update docs', owner: 'Maya' }],
      open_questions: ['Should we add weekly digests in Q4?'],
    });

    const parsedRec = parseAndValidateLlmResponse(
      `\`\`\`json\n${validRecordingRaw}\n\`\`\``,
      'recording'
    );
    assert.equal(parsedRec.kind, 'recording');
    if (parsedRec.kind === 'recording') {
      assert.equal(parsedRec.data.decisions.length, 1);
      assert.equal(parsedRec.data.decisions[0].quote, 'Agreed, May 19 is final.');
    }

    const validLinkRaw = JSON.stringify({
      title: 'Architecture Talk',
      overview: 'Overview sentence one. Overview sentence two.',
      summary: 'A concise summary of the video.',
      key_points: ['Point 1'],
      key_takeaways: [{ text: 'Takeaway 1', quote: 'Exact line', speaker: '', timestamp: '01:10' }],
    });
    const parsedLink = parseAndValidateLlmResponse(validLinkRaw, 'link');
    assert.equal(parsedLink.kind, 'link');

    // Invalid JSON or missing required quote on a decision must throw
    assert.throws(() => parseAndValidateLlmResponse('not valid json', 'recording'));
    assert.throws(() =>
      parseAndValidateLlmResponse(
        JSON.stringify({
          title: 'Bad',
          overview: 'Two sentences.',
          summary: 'Summary.',
          key_points: [],
          decisions: [{ text: 'Decision without supporting quote' }],
          action_items: [],
          open_questions: [],
        }),
        'recording'
      )
    );
  });

  test('missing-key message names the exact env variable and stays quiet in MOCK_MODE', () => {
    const noKeys = loadConfig({
      TRANSCRIPTION_PROVIDER: 'assemblyai',
      TRANSCRIPTION_API_KEY: '',
      LLM_PROVIDER: 'gemini',
      GEMINI_API_KEY: '',
      MOCK_MODE: 'false',
    });
    const msg = getMissingKeyMessage(noKeys, { needTranscription: true, needLlm: true });
    assert.ok(msg);
    assert.match(msg, /TRANSCRIPTION_API_KEY/);
    assert.match(msg, /GEMINI_API_KEY/);

    const mockCfg = loadConfig({
      TRANSCRIPTION_API_KEY: '',
      GEMINI_API_KEY: '',
      MOCK_MODE: 'true',
      ALLOWED_EMAILS: '5',
      LINK_ALLOWED_DOMAINS: '5',
    });
    assert.equal(getMissingKeyMessage(mockCfg, { needTranscription: true, needLlm: true }), null);
    assert.deepEqual(mockCfg.allowedEmails, []);
    assert.deepEqual(mockCfg.linkAllowedDomains, []);

    const validLists = loadConfig({
      ALLOWED_EMAILS: 'Alice@Example.com, invalid',
      LINK_ALLOWED_DOMAINS: 'youtube.com, youtu.be',
    });
    assert.deepEqual(validLists.allowedEmails, ['alice@example.com']);
    assert.deepEqual(validLists.linkAllowedDomains, ['youtube.com', 'youtu.be']);
  });

  test('silent-audio detection warns at 60 continuous seconds and resets on sound', () => {
    let state = { silentSinceMs: null as number | null, warnSilent: false };

    state = evaluateSilenceState(state, 0.001, 1000);
    assert.equal(state.warnSilent, false);
    assert.equal(state.silentSinceMs, 1000);

    // 59 seconds later: still no warning
    state = evaluateSilenceState(state, 0.002, 60_000);
    assert.equal(state.warnSilent, false);

    // 60 seconds continuous silence: warning activates
    state = evaluateSilenceState(state, 0.002, 61_000);
    assert.equal(state.warnSilent, true);

    // Non-silent audio arrives: resets immediately
    state = evaluateSilenceState(state, 0.05, 62_000);
    assert.equal(state.warnSilent, false);
    assert.equal(state.silentSinceMs, null);
  });

  test('chunk joining concatenates chunks in numeric sequence order', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mr-chunks-'));
    try {
      await fs.promises.writeFile(path.join(tmpDir, 'chunk_000002.bin'), Buffer.from('CCC'));
      await fs.promises.writeFile(path.join(tmpDir, 'chunk_000000.bin'), Buffer.from('AAA'));
      await fs.promises.writeFile(path.join(tmpDir, 'chunk_000001.bin'), Buffer.from('BBB'));

      const outPath = path.join(tmpDir, 'joined.webm');
      const res = await joinChunksInOrder(tmpDir, outPath);
      const joined = await fs.promises.readFile(res.joinedPath, 'utf8');
      assert.equal(joined, 'AAABBBCCC');
      assert.equal(res.totalBytes, 9);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('server-side audio chunk validation rejects non-audio files', () => {
    assert.equal(validateAudioChunkBuffer(makeWebmChunk(), 0, 'audio/webm').valid, true);
    assert.equal(
      validateAudioChunkBuffer(Buffer.from('<html>not audio</html>'), 0, 'audio/webm').valid,
      false
    );
    assert.equal(
      validateAudioChunkBuffer(Buffer.from('MZexe'), 1, 'audio/webm').valid,
      false
    );
  });

  test('SSRF protection rejects localhost, private IPs, metadata IP, credentials, and bad schemes', async () => {
    assert.equal(isPublicIpAddress('127.0.0.1'), false);
    assert.equal(isPublicIpAddress('10.0.0.1'), false);
    assert.equal(isPublicIpAddress('172.16.0.1'), false);
    assert.equal(isPublicIpAddress('192.168.1.10'), false);
    assert.equal(isPublicIpAddress('169.254.169.254'), false);
    assert.equal(isPublicIpAddress('::1'), false);
    assert.equal(isPublicIpAddress('::ffff:127.0.0.1'), false);
    assert.equal(isPublicIpAddress('::ffff:169.254.169.254'), false);
    assert.equal(isPublicIpAddress('93.184.216.34'), true);

    const fakePublicDns = async () => [{ address: '93.184.216.34' }];
    const fakeMetadataDns = async () => [{ address: '169.254.169.254' }];

    await assert.rejects(() => validateSafePublicUrl('http://localhost:8000/test', [], fakePublicDns));
    await assert.rejects(() => validateSafePublicUrl('http://127.0.0.1/test', [], fakePublicDns));
    await assert.rejects(() => validateSafePublicUrl('http://10.1.2.3/test', [], fakePublicDns));
    await assert.rejects(() => validateSafePublicUrl('http://192.168.0.1/test', [], fakePublicDns));
    await assert.rejects(() =>
      validateSafePublicUrl('http://169.254.169.254/latest/meta-data/', [], fakePublicDns)
    );
    await assert.rejects(() => validateSafePublicUrl('http://[::1]/test', [], fakePublicDns));
    await assert.rejects(() => validateSafePublicUrl('file:///etc/passwd', [], fakePublicDns));
    await assert.rejects(() =>
      validateSafePublicUrl('https://user:pass@youtube.com/watch?v=1', [], fakePublicDns)
    );
    await assert.rejects(() =>
      validateSafePublicUrl('https://sneaky.example.com/watch', [], fakeMetadataDns)
    );

    const okUrl = await validateSafePublicUrl(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      [],
      fakePublicDns
    );
    assert.equal(okUrl.hostname, 'www.youtube.com');
  });

  describe('HTTP API auth, isolation, limits, and mock end-to-end flow', () => {
    let db: DatabaseStore;
    let server: http.Server;
    let baseUrl: string;
    let tmpUploadDir: string;

    before(async () => {
      tmpUploadDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mr-api-uploads-'));
      db = createDatabaseStore({ sqlitePath: ':memory:' });
      await db.init();
      const cfg = loadConfig({
        MOCK_MODE: 'true',
        ALLOW_SIGNUP: 'true',
        MAX_LOGIN_ATTEMPTS: '5',
        LOGIN_LOCKOUT_MINUTES: '15',
        MAX_CHUNK_MB: '1',
        MAX_RECORDING_MB: '2',
        UPLOAD_DIR: tmpUploadDir,
        SECRET_KEY: 'test-secret-key',
      });
      const started = await startTestServer(db, cfg);
      server = started.server;
      baseUrl = started.baseUrl;
    });

    after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.promises.rm(tmpUploadDir, { recursive: true, force: true });
    });

    test('unauthenticated requests are refused with 401', async () => {
      const r1 = await fetch(`${baseUrl}/api/results`);
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${baseUrl}/api/recordings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: '{}',
      });
      assert.equal(r2.status, 401);

      const r3 = await fetch(`${baseUrl}/api/links/summarise`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: JSON.stringify({ url: 'https://youtube.com/watch?v=123' }),
      });
      assert.equal(r3.status, 401);
    });

    test('sign-up, sign-in, cross-user isolation, oversized chunk/recording limits, and mock flow', async () => {
      // Short password refused
      const badSignup = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'short' }),
      });
      assert.equal(badSignup.status, 400);

      // Sign up Alice
      const aliceRes = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'alice-strong-password' }),
      });
      assert.equal(aliceRes.status, 201);
      const aliceCookie = extractCookie(aliceRes);
      assert.ok(aliceCookie.includes('mr_session='));

      // Sign up Bob
      const bobRes = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: JSON.stringify({ email: 'bob@example.com', password: 'bob-strong-password' }),
      });
      assert.equal(bobRes.status, 201);
      const bobCookie = extractCookie(bobRes);

      // Alice starts a recording and uploads 2 chunks
      const startRec = await fetch(`${baseUrl}/api/recordings`, {
        method: 'POST',
        headers: {
          Cookie: aliceCookie,
          'Content-Type': 'application/json',
          'X-Requested-With': 'MeetingRecap',
        },
        body: '{}',
      });
      assert.equal(startRec.status, 201);
      const { recording } = (await startRec.json()) as { recording: { id: string } };

      // Oversized chunk (> 1 MB limit in test config) is rejected with 413
      const hugeChunk = new Uint8Array(makeWebmChunk(1024 * 1024 + 5000));
      const hugeRes = await fetch(`${baseUrl}/api/recordings/${recording.id}/chunks?seq=0`, {
        method: 'POST',
        headers: {
          Cookie: aliceCookie,
          'Content-Type': 'audio/webm',
          'X-Requested-With': 'MeetingRecap',
        },
        body: hugeChunk,
      });
      assert.equal(hugeRes.status, 413);

      // Upload valid chunks exceeding MAX_RECORDING_MB (2 MB) across 3 chunks:
      // 900 KB + 900 KB succeeds; 3rd 900 KB exceeds 2 MB and is rejected while keeping chunks 0 & 1
      const c0 = new Uint8Array(makeWebmChunk(900 * 1024));
      const c1 = new Uint8Array(Buffer.alloc(900 * 1024, 0xbb));
      const c2 = new Uint8Array(Buffer.alloc(900 * 1024, 0xcc));

      const up0 = await fetch(
        `${baseUrl}/api/recordings/${recording.id}/chunks?seq=0&durationSeconds=30`,
        {
          method: 'POST',
          headers: {
            Cookie: aliceCookie,
            'Content-Type': 'audio/webm',
            'X-Requested-With': 'MeetingRecap',
          },
          body: c0,
        }
      );
      assert.equal(up0.status, 200);

      const up1 = await fetch(
        `${baseUrl}/api/recordings/${recording.id}/chunks?seq=1&durationSeconds=60`,
        {
          method: 'POST',
          headers: {
            Cookie: aliceCookie,
            'Content-Type': 'audio/webm',
            'X-Requested-With': 'MeetingRecap',
          },
          body: c1,
        }
      );
      assert.equal(up1.status, 200);

      const up2 = await fetch(
        `${baseUrl}/api/recordings/${recording.id}/chunks?seq=2&durationSeconds=90`,
        {
          method: 'POST',
          headers: {
            Cookie: aliceCookie,
            'Content-Type': 'audio/webm',
            'X-Requested-With': 'MeetingRecap',
          },
          body: c2,
        }
      );
      assert.equal(up2.status, 413);
      const up2Body = (await up2.json()) as { limitReached?: boolean };
      assert.equal(up2Body.limitReached, true);

      // Bob CANNOT upload a chunk to Alice's recording
      const bobChunkAttempt = await fetch(`${baseUrl}/api/recordings/${recording.id}/chunks?seq=9`, {
        method: 'POST',
        headers: {
          Cookie: bobCookie,
          'Content-Type': 'audio/webm',
          'X-Requested-With': 'MeetingRecap',
        },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      assert.equal(bobChunkAttempt.status, 404);

      // Alice completes recording -> Mock transcription + Mock LLM summary
      const compRes = await fetch(`${baseUrl}/api/recordings/${recording.id}/complete`, {
        method: 'POST',
        headers: {
          Cookie: aliceCookie,
          'Content-Type': 'application/json',
          'X-Requested-With': 'MeetingRecap',
        },
        body: '{}',
      });
      assert.equal(compRes.status, 202);

      // Wait briefly for mock async pipeline to finish
      let resultId: string | null = null;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const poll = await fetch(`${baseUrl}/api/recordings/${recording.id}`, {
          headers: { Cookie: aliceCookie },
        });
        const pollData = (await poll.json()) as {
          recording: { status: string };
          resultId: string | null;
        };
        if (pollData.recording.status === 'done' && pollData.resultId) {
          resultId = pollData.resultId;
          break;
        }
      }
      assert.ok(resultId, 'Expected mock recording pipeline to save a result');

      // Alice sees her result; Bob does NOT see it and CANNOT read or delete it
      const aliceResults = await fetch(`${baseUrl}/api/results`, {
        headers: { Cookie: aliceCookie },
      });
      const aliceList = (await aliceResults.json()) as { results: Array<{ id: string }> };
      assert.equal(aliceList.results.length, 1);

      const bobResults = await fetch(`${baseUrl}/api/results`, {
        headers: { Cookie: bobCookie },
      });
      const bobList = (await bobResults.json()) as { results: Array<{ id: string }> };
      assert.equal(bobList.results.length, 0);

      const bobReadAlice = await fetch(`${baseUrl}/api/results/${resultId}`, {
        headers: { Cookie: bobCookie },
      });
      assert.equal(bobReadAlice.status, 404);

      const bobDeleteAlice = await fetch(`${baseUrl}/api/results/${resultId}`, {
        method: 'DELETE',
        headers: {
          Cookie: bobCookie,
          'Content-Type': 'application/json',
          'X-Requested-With': 'MeetingRecap',
        },
        body: '{}',
      });
      assert.equal(bobDeleteAlice.status, 404);
    });

    test('rate limiter locks out after 5 failed sign-in attempts for same email + IP', async () => {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/signin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
          body: JSON.stringify({ email: 'alice@example.com', password: 'wrong-password-123' }),
        });
        assert.equal(res.status, i === 4 ? 429 : 401);
      }

      const lockedRes = await fetch(`${baseUrl}/api/auth/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MeetingRecap' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'alice-strong-password' }),
      });
      assert.equal(lockedRes.status, 429);
      const body = (await lockedRes.json()) as { error: string };
      assert.match(body.error, /Too many attempts, try again in 15 minutes/i);
    });
  });
});
