import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type http from 'http';
import { markActivity } from '../management/activity.ts';
import type { CoreTokenPayload } from '../management/types.ts';

export type { CoreTokenPayload };

const SESSION_COOKIE_NAME = 'core_session';
const SESSION_TTL_SECONDS = 4 * 60 * 60; // 4 hours

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

export function getCoreAuthConfig() {
  const secret = String(process.env.CORE_SIGNING_SECRET || '').trim();
  const requireAuth =
    String(process.env.REQUIRE_CORE_AUTH || '')
      .trim()
      .toLowerCase() === 'true' || secret.length > 0;
  const allowedOrigins = String(process.env.ALLOWED_FRAME_ORIGINS || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return { secret, requireAuth, allowedOrigins };
}

export function signCoreJwt(payload: Record<string, unknown>, secret: string, ttlSeconds = SESSION_TTL_SECONDS): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + ttlSeconds,
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(signingInput).digest());
  return `${signingInput}.${sig}`;
}

export function verifyCoreJwt(token: string, secret: string): CoreTokenPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  try {
    const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    if (!header || header.alg !== 'HS256') return null;

    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest();
    const providedSig = base64UrlDecode(sigB64);

    if (expectedSig.length !== providedSig.length) return null;
    if (!crypto.timingSafeEqual(expectedSig, providedSig)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as CoreTokenPayload;
    if (!payload || typeof payload.exp !== 'number') return null;

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp <= now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 30) return null;

    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function extractBearerToken(authHeader: string | undefined): string {
  if (!authHeader) return '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function isHttpsRequest(req: Request | http.IncomingMessage): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (xfProto.includes('https')) return true;
  if ((req as any).secure || (req.socket as any)?.encrypted) return true;
  const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = (xfHost || String(req.headers.host || '').trim()).toLowerCase();
  // Cloud sandbox hosts (e.g., *.e2b.app / *.e2b.dev / *.run.app) terminate TLS at the edge even if x-forwarded-proto is omitted
  if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1') && !host.startsWith('0.0.0.0')) {
    return true;
  }
  return false;
}

function isSameOriginRequest(origin: string | undefined, req: Request | http.IncomingMessage): boolean {
  if (!origin) return false;
  try {
    const originUrl = new URL(origin);
    const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const rawHost = xfHost || String(req.headers.host || '').trim();
    if (!rawHost) return false;
    return originUrl.host.toLowerCase() === rawHost.toLowerCase();
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  allowedOrigins: string[],
  req?: Request | http.IncomingMessage
): boolean {
  if (allowedOrigins.length === 0) return true;
  if (!origin) return false;
  if (allowedOrigins.includes(origin)) return true;
  if (req && isSameOriginRequest(origin, req)) return true;
  return false;
}

export function createCoreAuthMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const { secret, requireAuth, allowedOrigins } = getCoreAuthConfig();

    if (allowedOrigins.length > 0) {
      res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${allowedOrigins.join(' ')}`);
    }

    // Always allow health probe for Docker HEALTHCHECK and E2B ready_cmd
    if (req.path === '/api/health') {
      return next();
    }

    // Opt-out only when both REQUIRE_CORE_AUTH != "true" AND CORE_SIGNING_SECRET is unset (local dev)
    if (!requireAuth) {
      return next();
    }

    // Fail closed if production/container auth is required but secret wasn't injected
    if (!secret) {
      console.warn(`[Auth] 503 on ${req.method} ${req.path}: REQUIRE_CORE_AUTH=true but CORE_SIGNING_SECRET is missing.`);
      return res.status(503).json({
        error: 'Sandbox authentication is required (REQUIRE_CORE_AUTH=true) but CORE_SIGNING_SECRET is missing.',
      });
    }

    // 1. Handle iframe/initial navigation exchange (?token=<short-lived-jwt>) -> HttpOnly cookie + clean URL redirect
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (req.method === 'GET' && queryToken && !req.path.startsWith('/api/')) {
      const payload = verifyCoreJwt(queryToken, secret);
      if (!payload) {
        return res.status(401).send('Invalid or expired session token.');
      }

      const sessionJwt = signCoreJwt(
        {
          sub: payload.sub || 'sandbox-user',
          typ: 'core_session',
          role: 'portal',
        },
        secret
      );
      markActivity();
      const isHttps = isHttpsRequest(req);
      const cookieFlags = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionJwt)}`,
        'Path=/',
        'HttpOnly',
        `Max-Age=${SESSION_TTL_SECONDS}`,
        isHttps ? 'SameSite=None' : 'SameSite=Lax',
        ...(isHttps ? ['Secure'] : []),
      ].join('; ');
      res.setHeader('Set-Cookie', cookieFlags);

      const urlObj = new URL(req.originalUrl || '/', 'http://localhost');
      urlObj.searchParams.delete('token');
      const cleanPath = urlObj.pathname + (urlObj.searchParams.toString() ? `?${urlObj.searchParams.toString()}` : '');
      return res.redirect(302, cleanPath || '/');
    }

    // 2. Verify Authorization: Bearer <jwt> OR HttpOnly core_session cookie
    const bearerToken = extractBearerToken(req.headers.authorization);
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
    const candidate = bearerToken || cookieToken;

    const verified = verifyCoreJwt(candidate, secret);
    if (!verified) {
      console.warn(`[Auth] 401 on ${req.method} ${req.path}: missing or invalid token.`);
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ error: 'Unauthorized: missing or invalid sandbox token.' });
      }
      return res.status(401).send('Unauthorized: missing or invalid sandbox session.');
    }

    res.locals.coreAuth = verified;
    return next();
  };
}

/**
 * Guards Management control-plane endpoints so browser/portal iframe tokens
 * (cookie sessions with typ="core_session" or tokens with role="portal") cannot
 * mutate runtime LLM config, proxy tunnels, or sandbox session state when auth is enabled.
 */
export function requireManagementCaller() {
  return (req: Request, res: Response, next: NextFunction) => {
    const { secret, requireAuth } = getCoreAuthConfig();
    if (!requireAuth) {
      return next();
    }

    let payload = res.locals.coreAuth as CoreTokenPayload | undefined;
    if (!payload && secret) {
      const bearerToken = extractBearerToken(req.headers.authorization);
      const cookies = parseCookies(req.headers.cookie);
      const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
      const candidate = bearerToken || cookieToken;
      payload = verifyCoreJwt(candidate, secret) || undefined;
    }

    if (!payload) {
      console.warn(`[Auth] 401 on ${req.method} ${req.path}: missing or invalid management token.`);
      return res.status(401).json({ error: 'Unauthorized: missing or invalid management token.' });
    }

    if (payload.typ === 'core_session' || payload.role === 'portal') {
      console.warn(`[Auth] 403 on ${req.method} ${req.path}: portal/cookie token cannot call management endpoint.`);
      return res.status(403).json({
        error: 'Forbidden: management-scoped credentials are required for this endpoint.',
      });
    }

    return next();
  };
}

export function verifyCoreWsUpgrade(req: http.IncomingMessage): { ok: boolean; reason?: string } {
  const { secret, requireAuth, allowedOrigins } = getCoreAuthConfig();
  if (!requireAuth) return { ok: true };
  if (!secret) return { ok: false, reason: '503 Service Unavailable' };

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (allowedOrigins.length > 0 && !isAllowedOrigin(origin, allowedOrigins, req)) {
    return { ok: false, reason: '403 Forbidden' };
  }

  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const queryToken = reqUrl.searchParams.get('token')?.trim() || '';
  const bearerToken = extractBearerToken(req.headers.authorization);
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';

  const candidate = bearerToken || queryToken || cookieToken;
  if (!verifyCoreJwt(candidate, secret)) {
    return { ok: false, reason: '401 Unauthorized' };
  }

  return { ok: true };
}
