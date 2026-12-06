import crypto from 'node:crypto';
import fs from 'node:fs';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  clearSessionCookie,
  computeSessionExpiryIso,
  createRequireAuth,
  csrfProtectMiddleware,
  generateSessionToken,
  getClientIp,
  hashPassword,
  hashSessionToken,
  LoginRateLimiter,
  parseCookies,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  verifyPassword,
} from './auth.ts';
import { getMissingKeyMessage, type AppConfig } from './config.ts';
import type { DatabaseStore } from './db.ts';
import { processLinkSummary } from './links.ts';
import {
  getChunkFilePath,
  getRecordingChunkDir,
  processRecordingPipeline,
  removeRecordingAudioFiles,
  validateAudioChunkBuffer,
} from './pipeline.ts';
import {
  LinkSummaryRequestSchema,
  SignInRequestSchema,
  SignUpRequestSchema,
  UpdateDecisionsRequestSchema,
} from './schemas.ts';

export function createApp(db: DatabaseStore, config: AppConfig): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const rateLimiter = new LoginRateLimiter(config.maxLoginAttempts, config.loginLockoutMinutes);
  const requireAuth = createRequireAuth(db, config);

  // Enforce CSRF safeguards on all state-changing API requests
  app.use('/api', csrfProtectMiddleware);

  // Chunk upload route uses raw binary parser BEFORE global express.json()
  app.post(
    '/api/recordings/:id/chunks',
    requireAuth,
    express.raw({
      type: '*/*',
      limit: `${config.maxChunkMb + 2}mb`,
    }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user!.id;
        const recordingId = String(req.params.id || '');
        const recording = await db.getRecordingForUser(recordingId, userId);

        if (!recording) {
          res.status(404).json({ error: 'Recording session not found.' });
          return;
        }
        if (recording.status !== 'recording') {
          res.status(409).json({ error: 'This recording session is no longer accepting chunks.' });
          return;
        }

        const seqParam = req.query.seq ?? req.headers['x-chunk-seq'];
        const seq = Number(seqParam);
        if (!Number.isInteger(seq) || seq < 0 || seq > 100_000) {
          res.status(400).json({ error: 'Invalid chunk sequence number.' });
          return;
        }

        const durationParam = req.query.durationSeconds ?? req.headers['x-recording-duration'];
        const durationSeconds =
          durationParam !== undefined && Number.isFinite(Number(durationParam))
            ? Math.max(0, Math.floor(Number(durationParam)))
            : recording.duration_seconds;

        const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const maxChunkBytes = config.maxChunkMb * 1024 * 1024;
        if (buffer.length > maxChunkBytes) {
          res.status(413).json({
            error: `Audio chunk exceeds the ${config.maxChunkMb} MB limit.`,
          });
          return;
        }

        const validation = validateAudioChunkBuffer(
          buffer,
          seq,
          typeof req.headers['content-type'] === 'string'
            ? req.headers['content-type']
            : undefined
        );
        if (!validation.valid) {
          res.status(415).json({ error: validation.reason });
          return;
        }

        const chunkDir = getRecordingChunkDir(config.uploadDir, recordingId);
        await fs.promises.mkdir(chunkDir, { recursive: true });
        const chunkPath = getChunkFilePath(chunkDir, seq);

        // Idempotently ignore duplicate sequence numbers
        if (fs.existsSync(chunkPath)) {
          res.json({
            duplicate: true,
            seq,
            totalBytes: recording.total_bytes,
            chunkCount: recording.chunk_count,
          });
          return;
        }

        const maxRecordingBytes = config.maxRecordingMb * 1024 * 1024;
        const maxRecordingSeconds = config.maxRecordingHours * 3600;

        if (recording.total_bytes + buffer.length > maxRecordingBytes) {
          res.status(413).json({
            limitReached: true,
            error: `Recording reached the ${config.maxRecordingMb} MB limit. Stop and process the audio already saved.`,
          });
          return;
        }

        if (durationSeconds > maxRecordingSeconds) {
          res.status(413).json({
            limitReached: true,
            error: `Recording reached the ${config.maxRecordingHours}-hour limit. Stop and process the audio already saved.`,
          });
          return;
        }

        await fs.promises.writeFile(chunkPath, buffer);
        const updated = await db.updateRecording(recordingId, userId, {
          total_bytes: recording.total_bytes + buffer.length,
          chunk_count: recording.chunk_count + 1,
          duration_seconds: Math.max(recording.duration_seconds, durationSeconds),
        });

        res.json({
          duplicate: false,
          seq,
          totalBytes: updated?.total_bytes ?? recording.total_bytes + buffer.length,
          chunkCount: updated?.chunk_count ?? recording.chunk_count + 1,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.use('/api', express.json({ limit: '1mb' }));

  // Public health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, driver: db.driver });
  });

  // Public auth/session status + non-secret config info (never exposes API keys)
  app.get('/api/auth/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      let user: { id: string; email: string } | null = null;

      if (token) {
        const tokenHash = hashSessionToken(token, config.secretKey);
        const session = await db.getSessionByTokenHash(tokenHash);
        if (session && new Date(session.expires_at).getTime() > Date.now()) {
          user = { id: session.user_id, email: session.email };
        }
      }

      res.json({
        authenticated: Boolean(user),
        user,
        config: {
          allowSignup: config.allowSignup,
          mockMode: config.mockMode,
          missingRecordingKeyMessage: getMissingKeyMessage(config, {
            needTranscription: true,
            needLlm: true,
          }),
          missingLinkKeyMessage: getMissingKeyMessage(config, {
            needTranscription: false,
            needLlm: true,
          }),
          limits: {
            maxChunkMb: config.maxChunkMb,
            maxRecordingMb: config.maxRecordingMb,
            maxRecordingHours: config.maxRecordingHours,
            maxLinkMb: config.maxLinkMb,
            maxLinkMinutes: config.maxLinkMinutes,
          },
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/signup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!config.allowSignup) {
        res.status(400).json({ error: 'New account sign-ups are currently disabled.' });
        return;
      }

      const parsed = SignUpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid sign-up input.' });
        return;
      }

      const email = parsed.data.email.toLowerCase();
      if (config.allowedEmails.length > 0 && !config.allowedEmails.includes(email)) {
        res.status(400).json({ error: 'This email address is not on the allowed list.' });
        return;
      }

      const existing = await db.getUserByEmail(email);
      if (existing) {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }

      const passwordHash = await hashPassword(parsed.data.password);
      const user = await db.createUser({
        id: crypto.randomUUID(),
        email,
        password_hash: passwordHash,
      });

      const rawToken = generateSessionToken();
      await db.createSession({
        id: crypto.randomUUID(),
        user_id: user.id,
        token_hash: hashSessionToken(rawToken, config.secretKey),
        expires_at: computeSessionExpiryIso(),
      });

      setSessionCookie(req, res, rawToken);
      res.status(201).json({ user: { id: user.id, email: user.email } });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/signin', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = SignInRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid sign-in input.' });
        return;
      }

      const email = parsed.data.email.toLowerCase();
      const clientIp = getClientIp(req);

      if (rateLimiter.checkBlocked(email, clientIp)) {
        res.status(429).json({
          error: `Too many attempts, try again in ${config.loginLockoutMinutes} minutes.`,
        });
        return;
      }

      const user = await db.getUserByEmail(email);
      const passwordOk = user ? await verifyPassword(parsed.data.password, user.password_hash) : false;

      if (!user || !passwordOk) {
        rateLimiter.recordFailure(email, clientIp);
        if (rateLimiter.checkBlocked(email, clientIp)) {
          res.status(429).json({
            error: `Too many attempts, try again in ${config.loginLockoutMinutes} minutes.`,
          });
          return;
        }
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      rateLimiter.reset(email, clientIp);

      const rawToken = generateSessionToken();
      await db.createSession({
        id: crypto.randomUUID(),
        user_id: user.id,
        token_hash: hashSessionToken(rawToken, config.secretKey),
        expires_at: computeSessionExpiryIso(),
      });

      setSessionCookie(req, res, rawToken);
      res.json({ user: { id: user.id, email: user.email } });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/signout', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      if (token) {
        const tokenHash = hashSessionToken(token, config.secretKey);
        await db.deleteSessionByTokenHash(tokenHash);
      }
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // --- Protected Routes (all require valid DB-backed session & filter by req.user.id) ---

  app.get('/api/recordings', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordings = await db.listRecordingsForUser(req.user!.id);
      res.json({ recordings });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/recordings/active', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recording = await db.getActiveRecordingForUser(req.user!.id);
      res.json({ recording });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/recordings', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id;
      const active = await db.getActiveRecordingForUser(userId);
      if (active) {
        res.status(409).json({
          error: 'You already have an active recording session. Stop or discard it before starting a new one.',
          activeRecording: active,
        });
        return;
      }

      const recordingId = crypto.randomUUID();
      const recording = await db.createRecording({ id: recordingId, user_id: userId });
      await fs.promises.mkdir(getRecordingChunkDir(config.uploadDir, recordingId), {
        recursive: true,
      });

      res.status(201).json({ recording });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/recordings/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id;
      const recording = await db.getRecordingForUser(String(req.params.id), userId);
      if (!recording) {
        res.status(404).json({ error: 'Recording not found.' });
        return;
      }

      const userResults = await db.listResultsForUser(userId);
      const linkedResult = userResults.find((r) => r.recording_id === recording.id) || null;

      res.json({
        recording,
        resultId: linkedResult?.id ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/recordings/:id/complete',
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user!.id;
        const recordingId = String(req.params.id);
        const recording = await db.getRecordingForUser(recordingId, userId);
        if (!recording) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }
        if (recording.status === 'processing') {
          res.status(202).json({ recording, status: 'processing' });
          return;
        }
        if (recording.chunk_count === 0) {
          await db.updateRecording(recordingId, userId, {
            status: 'failed',
            processing_step: 'failed',
            error_message: 'No audio chunks were received before stopping.',
          });
          res.status(400).json({ error: 'No audio was recorded. Please try again.' });
          return;
        }

        const missingMsg = getMissingKeyMessage(config, {
          needTranscription: true,
          needLlm: true,
        });
        if (missingMsg) {
          await db.updateRecording(recordingId, userId, {
            status: 'failed',
            processing_step: 'failed',
            error_message: missingMsg,
          });
          res.status(422).json({ error: missingMsg });
          return;
        }

        await db.updateRecording(recordingId, userId, {
          status: 'processing',
          processing_step: 'joining',
          error_message: null,
        });

        // Run processing asynchronously so client can poll step progress cleanly
        void processRecordingPipeline(db, config, recordingId, userId).catch((err) => {
          console.error('[pipeline] Recording processing error:', err instanceof Error ? err.message : err);
        });

        res.status(202).json({ recordingId, status: 'processing' });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/recordings/:id/retry',
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user!.id;
        const recordingId = String(req.params.id);
        const recording = await db.getRecordingForUser(recordingId, userId);
        if (!recording) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }
        if (recording.status !== 'failed') {
          res.status(400).json({ error: 'Only failed recordings can be retried.' });
          return;
        }

        const chunkDir = getRecordingChunkDir(config.uploadDir, recordingId);
        if (!fs.existsSync(chunkDir)) {
          res.status(410).json({ error: 'Audio chunks for this recording are no longer on disk.' });
          return;
        }

        const missingMsg = getMissingKeyMessage(config, {
          needTranscription: true,
          needLlm: true,
        });
        if (missingMsg) {
          res.status(422).json({ error: missingMsg });
          return;
        }

        await db.updateRecording(recordingId, userId, {
          status: 'processing',
          processing_step: 'joining',
          error_message: null,
        });

        void processRecordingPipeline(db, config, recordingId, userId).catch((err) => {
          console.error('[pipeline] Retry failed:', err instanceof Error ? err.message : err);
        });

        res.status(202).json({ recordingId, status: 'processing' });
      } catch (err) {
        next(err);
      }
    }
  );

  app.delete(
    '/api/recordings/:id',
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user!.id;
        const recordingId = String(req.params.id);
        const deleted = await db.deleteRecordingForUser(recordingId, userId);
        if (!deleted) {
          res.status(404).json({ error: 'Recording not found.' });
          return;
        }
        await removeRecordingAudioFiles(config.uploadDir, recordingId).catch(() => undefined);
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/links/summarise',
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = LinkSummaryRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid link.' });
          return;
        }

        const { resultId } = await processLinkSummary(db, config, req.user!.id, parsed.data.url);
        const result = await db.getResultForUser(resultId, req.user!.id);
        res.status(201).json({ result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not summarise this link.';
        if (msg === "This link can't be used") {
          res.status(400).json({ error: msg });
          return;
        }
        if (
          msg.startsWith('Missing ') ||
          msg.includes('Use Record and share the tab instead') ||
          msg.includes('longer than') ||
          msg.includes('API request failed') ||
          msg.includes('Summary output could not be validated')
        ) {
          res.status(422).json({ error: msg });
          return;
        }
        next(err);
      }
    }
  );

  app.get('/api/results', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const results = await db.listResultsForUser(req.user!.id);
      res.json({ results });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/results/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await db.getResultForUser(String(req.params.id), req.user!.id);
      if (!result) {
        res.status(404).json({ error: 'Result not found.' });
        return;
      }
      res.json({ result });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/results/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const existing = await db.getResultForUser(String(req.params.id), req.user!.id);
      if (!existing) {
        res.status(404).json({ error: 'Result not found.' });
        return;
      }

      const parsed = UpdateDecisionsRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid update payload.' });
        return;
      }

      const nextContent = {
        ...existing.content,
        ...(parsed.data.decisions ? { decisions: parsed.data.decisions } : {}),
        ...(parsed.data.key_takeaways ? { key_takeaways: parsed.data.key_takeaways } : {}),
      };

      const updated = await db.updateResultContentForUser(existing.id, req.user!.id, nextContent);
      res.json({ result: updated });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/results/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const deleted = await db.deleteResultForUser(String(req.params.id), req.user!.id);
      if (!deleted) {
        res.status(404).json({ error: 'Result not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Central API error handler
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
        ? err.status
        : 500;
    if (status === 413) {
      res.status(413).json({ error: 'Uploaded payload exceeds the allowed size limit.' });
      return;
    }
    const message = err instanceof Error ? err.message : 'Internal server error.';
    console.error('[api] Error:', message);
    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: status >= 500 ? 'Something went wrong on the server.' : message,
    });
  });

  return app;
}
