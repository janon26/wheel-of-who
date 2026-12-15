import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CSP, EVENT_ID_RE, escapeHtml, originAllowed, parseCookies, serializeCookie, statusFor } from '../src/http.js';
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

describe('rate limiter', () => {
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
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['Referrer-Policy'], 'no-referrer');
    assert.equal(headers['X-Frame-Options'], 'DENY');
  });
});
