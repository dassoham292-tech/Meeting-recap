import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from './config.ts';
import type { DatabaseStore } from './db.ts';

export const SESSION_COOKIE_NAME = 'mr_session';
const SESSION_TTL_DAYS = 14;
const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60;

export interface AuthenticatedUser {
  id: string;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      sessionTokenHash?: string;
    }
  }
}

/**
 * Hashes a password with Node's built-in crypto.scrypt and a 16-byte random salt.
 */
export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt:${salt}:${derivedKey.toString('hex')}`);
    });
  });
}

/**
 * Verifies a plaintext password against a stored scrypt hash using constant-time comparison.
 */
export function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parts = storedHash.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
      return resolve(false);
    }
    const [, salt, keyHex] = parts;
    const expectedBuffer = Buffer.from(keyHex, 'hex');
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err || derivedKey.length !== expectedBuffer.length) {
        return resolve(false);
      }
      resolve(crypto.timingSafeEqual(derivedKey, expectedBuffer));
    });
  });
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashSessionToken(token: string, secretKey: string): string {
  return crypto.createHmac('sha256', secretKey).update(token).digest('hex');
}

/**
 * Parses cookie header manually to avoid extra middleware dependencies.
 */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) {
      try {
        result[name] = decodeURIComponent(val);
      } catch {
        result[name] = val;
      }
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (https) {
    // SameSite=None; Secure; Partitioned allows cookie auth inside HTTPS preview iframes.
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const https = isHttpsRequest(req);
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (https) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

interface AttemptBucket {
  count: number;
  lockedUntil: number | null;
}

/**
 * In-memory sign-in rate limiter keyed by (email + IP) together so a stranger
 * guessing at someone else's email from another IP cannot lock them out.
 */
export class LoginRateLimiter {
  private attempts = new Map<string, AttemptBucket>();

  constructor(
    private readonly maxAttempts: number,
    private readonly lockoutMinutes: number
  ) {}

  private key(email: string, ip: string): string {
    return `${email.toLowerCase()}::${ip || 'unknown'}`;
  }

  checkBlocked(email: string, ip: string, nowMs: number = Date.now()): boolean {
    const k = this.key(email, ip);
    const bucket = this.attempts.get(k);
    if (!bucket || !bucket.lockedUntil) return false;
    if (nowMs >= bucket.lockedUntil) {
      this.attempts.delete(k);
      return false;
    }
    return true;
  }

  recordFailure(email: string, ip: string, nowMs: number = Date.now()): void {
    const k = this.key(email, ip);
    const bucket = this.attempts.get(k) ?? { count: 0, lockedUntil: null };
    if (bucket.lockedUntil && nowMs >= bucket.lockedUntil) {
      bucket.count = 0;
      bucket.lockedUntil = null;
    }
    bucket.count += 1;
    if (bucket.count >= this.maxAttempts) {
      bucket.lockedUntil = nowMs + this.lockoutMinutes * 60 * 1000;
    }
    this.attempts.set(k, bucket);
  }

  reset(email: string, ip: string): void {
    this.attempts.delete(this.key(email, ip));
  }
}

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/**
 * Protects state-changing routes (POST, PUT, PATCH, DELETE) against cross-site abuse:
 * requires either our custom header (X-Requested-With: MeetingRecap) or application/json
 * content type, and checks Origin against Host/X-Forwarded-Host when Origin is sent.
 */
export function csrfProtectMiddleware(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }

  const customHeader = req.headers['x-requested-with'];
  const contentType = (req.headers['content-type'] || '').toLowerCase();
  const hasCustomHeader = typeof customHeader === 'string' && customHeader.length > 0;
  const hasJsonContentType = contentType.includes('application/json');

  if (!hasCustomHeader && !hasJsonContentType) {
    res.status(403).json({
      error: 'Request rejected. Missing required request header or JSON content type.',
    });
    return;
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const expectedHost = (
        (typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host'].split(',')[0].trim()
          : '') ||
        req.headers.host ||
        ''
      ).toLowerCase();
      if (expectedHost && originHost !== expectedHost) {
        res.status(403).json({ error: 'Cross-origin request rejected.' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid Origin header.' });
      return;
    }
  }

  next();
}

export function createRequireAuth(db: DatabaseStore, config: AppConfig) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const tokenHash = hashSessionToken(token, config.secretKey);
      const session = await db.getSessionByTokenHash(tokenHash);
      if (!session) {
        res.status(401).json({ error: 'Session is invalid or expired.' });
        return;
      }

      if (new Date(session.expires_at).getTime() <= Date.now()) {
        await db.deleteSessionByTokenHash(tokenHash);
        clearSessionCookie(req, res);
        res.status(401).json({ error: 'Session expired. Please sign in again.' });
        return;
      }

      req.user = { id: session.user_id, email: session.email };
      req.sessionTokenHash = tokenHash;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function computeSessionExpiryIso(): string {
  return new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
}
