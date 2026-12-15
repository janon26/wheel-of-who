// Small HTTP helpers shared by the Worker and the Durable Object. No platform
// imports, so they can be unit-tested in Node.

export const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;

/** Parse a Cookie header into a plain object. Later duplicates do not override earlier ones. */
export function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

/**
 * Build a Set-Cookie value. Always HttpOnly. `secure` should be true on https.
 * Only token-safe characters are allowed in names and values, which the
 * server-generated values (base64url, dots) always satisfy.
 */
export function serializeCookie(name, value, { maxAge, sameSite = 'Lax', secure = false, path = '/' } = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('bad cookie name');
  if (!/^[A-Za-z0-9_.-]*$/.test(value)) throw new Error('bad cookie value');
  let c = `${name}=${value}; Path=${path}; HttpOnly; SameSite=${sameSite}`;
  if (maxAge !== undefined) c += `; Max-Age=${Math.max(0, Math.floor(maxAge))}`;
  if (secure) c += '; Secure';
  return c;
}

export const hostCookieName = (eventId) => `wow_h_${eventId}`;
export const screenCookieName = (eventId) => `wow_s_${eventId}`;
export const deviceCookieName = (eventId) => `wow_d_${eventId}`;
export const ticketCookieName = (eventId) => `wow_t_${eventId}`;

/**
 * The security headers every response carries, and `public/_headers` repeats for static files (a test keeps
 * the two in step). Over plain http (local development) browsers ignore Strict-Transport-Security.
 */
export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff', // never guess a content type
  'Referrer-Policy': 'no-referrer', // secret links must not leak in a Referer header
  'X-Frame-Options': 'DENY', // nobody may frame these pages (also frame-ancestors in the CSP)
  'Strict-Transport-Security': 'max-age=31536000', // use https only, for a year
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=()', // features this app never needs
  'Cross-Origin-Opener-Policy': 'same-origin', // no other site can hold a reference to these windows
  'Cross-Origin-Resource-Policy': 'same-origin', // no other site can embed these responses
});

/** Headers for every response: the security headers, and nothing cached (names and tokens live here). */
export const BASE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  ...SECURITY_HEADERS,
});

/**
 * Strict CSP for HTML pages: scripts and styles only from our own origin, no
 * inline anything, no framing, same-origin fetch/WebSocket only.
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...BASE_HEADERS, ...headers },
  });
}

/** Add the security headers to an existing response (not for 101 upgrades). */
export function withSecurityHeaders(response, { html = false } = {}) {
  if (response.status === 101) return response;
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(BASE_HEADERS)) r.headers.set(k, v);
  if (html) r.headers.set('Content-Security-Policy', CSP);
  return r;
}

/** Cross-site request check for state-changing and upgrade requests. A missing Origin is allowed (non-browser clients). */
export function originAllowed(request, url) {
  const origin = request.headers.get('Origin');
  return origin === null || origin === url.origin;
}

/** Escape text for inclusion in an HTML body or attribute. */
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * An error as one safe line for the logs: its kind and message, with any run of 8 or more digits masked (an
 * Employee ID must never reach a log), control characters removed, and capped in length.
 */
export function safeErrorText(err) {
  const name = typeof err?.name === 'string' ? err.name : 'Error';
  let message;
  try {
    message = typeof err?.message === 'string' ? err.message : String(err ?? '');
  } catch {
    message = '(unprintable)'; // e.g. an object with no prototype: a logger must never throw while handling an error
  }
  return `${name}: ${message}`.replace(/[0-9]{8,}/g, '********').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
}

/** HTTP status for a core error code. */
export function statusFor(error) {
  switch (error) {
    case 'invalid':
      return 422;
    case 'device_banned':
      return 403;
    case 'purged':
      return 410;
    case 'emp_id_taken':
    case 'device_has_entry':
    case 'event_full':
    case 'registration_closed':
    case 'wrong_phase':
    case 'draw_pending':
    case 'draw_started':
    case 'division_in_use':
    case 'empty_pool':
    case 'no_entries':
      return 409;
    case 'not_found':
    case 'no_entry_for_device':
      return 404;
    default:
      return 400;
  }
}
