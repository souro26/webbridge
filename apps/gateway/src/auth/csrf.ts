import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function issueSignedCsrfToken(params: {
  secret: string;
  userId: string;
  ttlMs?: number;
  now?: number;
}): string {
  const nowMs = params.now ?? Date.now();
  const ttlMs = params.ttlMs ?? 10 * 60 * 1000;
  const expMs = nowMs + ttlMs;
  const nonce = randomBytes(24).toString('base64url');
  const sig = createHmac('sha256', params.secret)
    .update(`${nonce}.${params.userId}.${expMs}`, 'utf8')
    .digest('base64url');
  return `${nonce}.${expMs}.${sig}`;
}

export function verifySignedCsrfToken(params: {
  formToken: string | undefined;
  cookieToken: string | undefined;
  secret: string;
  userId: string;
  now?: number;
}): boolean {
  if (!params.formToken || !params.cookieToken) {
    return false;
  }
  if (!safeEqual(params.formToken, params.cookieToken)) {
    return false;
  }

  const parts = params.formToken.split('.');
  if (parts.length !== 3) {
    return false;
  }
  const [nonce, expStr, sig] = parts as [string, string, string];
  const expMs = Number.parseInt(expStr, 10);
  if (!nonce || !sig || !Number.isFinite(expMs)) {
    return false;
  }

  const nowMs = params.now ?? Date.now();
  if (nowMs >= expMs) {
    return false;
  }

  const expectedSig = createHmac('sha256', params.secret)
    .update(`${nonce}.${params.userId}.${expMs}`, 'utf8')
    .digest('base64url');

  return safeEqual(sig, expectedSig);
}

export function buildCsrfCookieHeader(params: {
  name: string;
  value: string;
  path: string;
  isSecure: boolean;
  maxAgeSec?: number;
}): string {
  const maxAge = params.maxAgeSec ?? 600;
  const parts = [
    `${params.name}=${encodeURIComponent(params.value)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${params.path}`,
    `Max-Age=${maxAge}`,
  ];
  if (params.isSecure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function validateSameOriginRequest(
  req: IncomingMessage,
  expectedOrigin: string,
): boolean {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string') {
    const normalized = secFetchSite.trim().toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'none') {
      return false;
    }
  }

  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string') {
    try {
      const parsed = new URL(originHeader.trim());
      if (parsed.origin !== expectedOrigin) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  if (typeof req.headers.referer === 'string') {
    try {
      const parsed = new URL(req.headers.referer.trim());
      if (parsed.origin !== expectedOrigin) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  // Reject state-changing browser requests that omit both Origin and Referer.
  return false;
}
