import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { BASE_HEADERS, CSP, EVENT_ID_RE, SECURITY_HEADERS, escapeHtml, originAllowed, parseCookies, safeErrorText, serializeCookie, statusFor } from '../src/http.js';
import { createLimiter } from '../src/ratelimit.js';

describe('cookies', () => {
  test('parseCookies reads pairs, ignores junk, and the first duplicate wins', () => {
    const c = parseCookies('a=1; b=two;  c=3=4; broken; a=override');
    assert.equal(c.a, '1');
    assert.equal(c.b, 'two');
    assert.equal(c.c, '3=4');
    assert.equal('broken' in c, false);
    assert.deepEqual(Object.keys(parseCookies(null)), []);
  });

  test('parseCookies has no prototype to pollute', () => {
    const c = parseCookies('__proto__=x; constructor=y');
    assert.equal(Object.getPrototypeOf(c), null);
  });

  test('serializeCookie is HttpOnly with the right attributes', () => {
    assert.equal(serializeCookie('n', 'v'), 'n=v; Path=/; HttpOnly; SameSite=Lax');
    assert.equal(
      serializeCookie('n', 'v', { maxAge: 300, sameSite: 'Strict', secure: true }),
      'n=v; Path=/; HttpOnly; SameSite=Strict; Max-Age=300; Secure',
    );
  });

  test('serializeCookie refuses names or values that could inject attributes', () => {
    assert.throws(() => serializeCookie('bad name', 'v'));
    assert.throws(() => serializeCookie('n', 'a; Path=/evil'));
    assert.throws(() => serializeCookie('n', 'a\r\nSet-Cookie: x=1'));
  });
});

describe('request checks', () => {
  const url = new URL('https://wheel.example/api/x');
  const req = (origin) => new Request(url, { headers: origin === undefined ? {} : { Origin: origin } });

  test('same origin and absent origin pass; any other origin fails', () => {
    assert.equal(originAllowed(req('https://wheel.example'), url), true);
    assert.equal(originAllowed(req(undefined), url), true);
    assert.equal(originAllowed(req('https://evil.example'), url), false);
    assert.equal(originAllowed(req('http://wheel.example'), url), false);
    assert.equal(originAllowed(req('null'), url), false);
  });

  test('event ids: 8-32 url-safe characters', () => {
    for (const ok of ['abcdefgh', 'A_b-C123xyz9', 'a'.repeat(32)]) assert.match(ok, EVENT_ID_RE);
    for (const bad of ['short', 'a'.repeat(33), 'has space1', 'dots.in.id1', '../../etc', '']) assert.doesNotMatch(bad, EVENT_ID_RE);
  });

  test('escapeHtml neutralises markup', () => {
    assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  });

  test('the CSP allows no inline script or style and no framing', () => {
    assert.match(CSP, /default-src 'none'/);
    assert.match(CSP, /script-src 'self'(;|$)/);
    assert.match(CSP, /style-src 'self'(;|$)/);
    assert.match(CSP, /frame-ancestors 'none'/);
    assert.doesNotMatch(CSP, /unsafe-inline|unsafe-eval|\*/);
  });

  test('statusFor maps core errors to sensible statuses', () => {
    assert.equal(statusFor('invalid'), 422);
    assert.equal(statusFor('emp_id_taken'), 409);
    assert.equal(statusFor('device_banned'), 403);
    assert.equal(statusFor('purged'), 410);
    assert.equal(statusFor('not_found'), 404);
    assert.equal(statusFor('reason_required'), 400);
  });
});

describe('safe error text for logs', () => {
  test('kind and message, on one line', () => {
    assert.equal(safeErrorText(new TypeError('bad thing')), 'TypeError: bad thing');
    assert.equal(safeErrorText('plain'), 'Error: plain');
    assert.equal(safeErrorText(undefined), 'Error: ');
    assert.equal(safeErrorText(null), 'Error: ');
  });

  test('an Employee ID (or any run of 8+ digits) never reaches a log', () => {
    const e = new Error('CHECK constraint failed: emp_id = 00002991 for Mark Ross, also 123456789012');
    const text = safeErrorText(e);
    assert.ok(!text.includes('00002991') && !text.includes('123456789012'), text);
    assert.match(text, /\*{8}/);
    assert.match(text, /^Error: CHECK constraint failed/);
  });

  test('short digit runs are left alone, control characters are removed, and the length is capped', () => {
    assert.equal(safeErrorText(new Error('code 1234567')), 'Error: code 1234567');
    const messy = safeErrorText(new Error('a' + String.fromCharCode(10) + 'b' + String.fromCharCode(9) + 'c' + String.fromCharCode(0) + 'd'));
    assert.ok(!/[\u0000-\u001f]/.test(messy), 'no control characters survive');
    assert.equal(messy, 'Error: a b c d');
    assert.ok(safeErrorText(new Error('x'.repeat(5000))).length <= 200);
  });

  test('an error object with odd fields does not throw', () => {
    assert.equal(typeof safeErrorText({ name: 5, message: {} }), 'string');
    assert.equal(safeErrorText(Object.create(null)), 'Error: (unprintable)');
  });
});

describe('rate limiter', () => {
  test('peek looks without counting, so only failures can be counted', () => {
    const l = createLimiter({ windowMs: 1000, max: 2 });
    for (let i = 0; i < 10; i++) assert.equal(l.peek('k', 0).ok, true, 'looking never uses up the allowance');
    l.hit('k', 0);
    assert.equal(l.peek('k', 1).ok, true);
    l.hit('k', 2);
    const blocked = l.peek('k', 3);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.retryAfterMs, 997);
    assert.equal(l.peek('other', 3).ok, true, 'other keys are unaffected');
    assert.equal(l.peek('k', 1000).ok, true, 'the window ends');
  });

  test('allows `max` hits per window then refuses, then recovers', () => {
    const l = createLimiter({ windowMs: 1000, max: 3 });
    assert.deepEqual([1, 2, 3].map(() => l.hit('k', 0).ok), [true, true, true]);
    const over = l.hit('k', 100);
    assert.equal(over.ok, false);
    assert.equal(over.retryAfterMs, 900);
    assert.equal(l.hit('k', 999).ok, false);
    assert.equal(l.hit('k', 1000).ok, true);
  });

  test('keys are independent', () => {
    const l = createLimiter({ windowMs: 1000, max: 1 });
    assert.equal(l.hit('a', 0).ok, true);
    assert.equal(l.hit('b', 0).ok, true);
    assert.equal(l.hit('a', 1).ok, false);
  });

  test('memory is bounded: expired keys are pruned and new keys are refused when full', () => {
    const l = createLimiter({ windowMs: 1000, max: 5, maxKeys: 10 });
    for (let i = 0; i < 10; i++) assert.equal(l.hit(`k${i}`, 0).ok, true);
    assert.equal(l.hit('new', 10).ok, false, 'full and nothing expired');
    assert.equal(l.size(), 10);
    assert.equal(l.hit('new', 2000).ok, true, 'old keys pruned');
    assert.ok(l.size() <= 10);
    assert.equal(l.hit('k3', 2001).ok, true);
  });
});

describe('static asset headers', () => {
  test('public/_headers carries the same CSP and security headers as the Worker', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
    const rules = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    assert.equal(rules[0], '/*');
    const headers = Object.fromEntries(rules.slice(1).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]));
    assert.equal(headers['Content-Security-Policy'], CSP, 'keep _headers and src/http.js in step');
    // Every security header the Worker sends is repeated for static files, with the same value, and nothing extra.
    assert.deepEqual({ ...headers, 'Content-Security-Policy': undefined }, { ...SECURITY_HEADERS, 'Content-Security-Policy': undefined });
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(headers[k], v, k);
  });

  test('the security headers are what they should be', () => {
    assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
    assert.equal(SECURITY_HEADERS['Referrer-Policy'], 'no-referrer');
    assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
    assert.match(SECURITY_HEADERS['Strict-Transport-Security'], /^max-age=[0-9]{7,}$/);
    assert.match(SECURITY_HEADERS['Cross-Origin-Opener-Policy'], /same-origin/);
    assert.match(SECURITY_HEADERS['Cross-Origin-Resource-Policy'], /same-origin/);
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment']) assert.match(SECURITY_HEADERS['Permissions-Policy'], new RegExp(`${feature}=\\(\\)`));
    assert.doesNotMatch(SECURITY_HEADERS['Permissions-Policy'], /wake|fullscreen/, 'the projector needs wake lock and full screen');
    assert.equal(BASE_HEADERS['Cache-Control'], 'no-store');
    for (const k of Object.keys(SECURITY_HEADERS)) assert.equal(BASE_HEADERS[k], SECURITY_HEADERS[k], `BASE_HEADERS must include ${k}`);
  });
});
