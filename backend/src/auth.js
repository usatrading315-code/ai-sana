import crypto from 'crypto';
import { AppError, isUuid } from './security.js';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function secretFor(cfg) {
  const explicit = String(process.env.SANA_SESSION_SECRET || '').trim();
  if (explicit.length >= 16) return explicit;
  // Derive from the server-only API key so no extra Render env var is required.
  // Rotating GEMINI_API_KEY invalidates existing tokens, which is desirable.
  return crypto.createHash('sha256').update(`sana-session-v1:${cfg.apiKey || 'no-key'}`).digest('hex');
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

export function issueDeviceToken(cfg, deviceId) {
  if (!isUuid(deviceId)) throw new AppError('BAD_REQUEST', 'A valid device id is required.', 400);
  if (!cfg.apiKey && cfg.provider !== 'mock') {
    throw new AppError('CONFIG', 'The server is not configured yet.', 503);
  }
  const now = Date.now();
  const payload = { d: deviceId, iat: now, exp: now + TOKEN_TTL_MS };
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secretFor(cfg)).update(body).digest('base64url');
  return { token: `${body}.${sig}`, deviceId, expiresAt: new Date(payload.exp).toISOString() };
}

export function verifyDeviceToken(cfg, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError('UNAUTHORIZED', 'A valid session token is required. Restart Sana to sign in again.', 401);
  }
  const expected = crypto.createHmac('sha256', secretFor(cfg)).update(parts[0]).digest();
  let given;
  try {
    given = Buffer.from(parts[1], 'base64url');
  } catch {
    throw new AppError('UNAUTHORIZED', 'Invalid session token. Restart Sana to sign in again.', 401);
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new AppError('UNAUTHORIZED', 'Invalid session token. Restart Sana to sign in again.', 401);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw new AppError('UNAUTHORIZED', 'Invalid session token.', 401);
  }
  if (!isUuid(payload?.d) || Number(payload.exp) < Date.now()) {
    throw new AppError('UNAUTHORIZED', 'Session expired. Restart Sana to sign in again.', 401);
  }
  return payload.d;
}

export function bearerToken(req) {
  const header = String(req.headers.authorization || '').trim();
  if (!header) return '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : '';
}

import { getConfig } from './config.js';

export function authMiddleware() {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (req.path === '/api/v1/health' || req.path === '/api/v1/ai/check' || req.path === '/api/v1/session') return next();
    const raw = bearerToken(req);
    const required = process.env.SANA_REQUIRE_AUTH === '1';
    if (!raw) {
      if (required) {
        return next(new AppError('UNAUTHORIZED', 'A session token is required. Restart Sana to sign in again.', 401));
      }
      req.authDeviceId = '';
      return next();
    }
    try {
      req.authDeviceId = verifyDeviceToken(getConfig(), raw);
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export function assertDeviceOwnership(req, deviceId) {
  const claimed = String(deviceId || '');
  if (req.authDeviceId && req.authDeviceId !== claimed) {
    throw new AppError('FORBIDDEN', 'This session belongs to a different device.', 403);
  }
  return claimed;
}
