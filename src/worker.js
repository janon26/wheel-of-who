// Worker: the stateless front door. It routes, serves the static pages, creates
// events, and forwards everything else to the right Event Durable Object. The
// DO checks the secret links itself, because the link epoch lives in the DO.

import { EventDO } from './event-do.js';
import { NewGateDO } from './new-gate.js';
import { MIN_CREATE_KEY, deriveLinkToken, secretIsUsable } from './auth.js';
import { randomToken } from './core/rng.js';
import { constantTimeEqual } from './core/validate.js';
import { EVENT_ID_RE, BASE_HEADERS, CSP, escapeHtml, json, safeErrorText, withSecurityHeaders } from './http.js';

export { EventDO, NewGateDO };

const PAGES = { h: '/host', s: '/screen', j: '/join' };
const MAX_NEW_BODY = 4096;

const htmlHeaders = { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY' };
const html = (body, status = 200) => new Response(body, { status, headers: htmlHeaders });

function stubFor(env, eventId) {
  return env.EVENT.get(env.EVENT.idFromName(eventId));
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      // Never show a visitor a raw platform error page, and never log anything that could hold personal data.
      console.error('worker error:', safeErrorText(err));
      return json({ ok: false, error: 'internal' }, 500);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/new') return handleNew(request, env, url);

  let m;
  // /h/<id>/<token> and /s/<id>/<token>: secret link, checked by the DO, which sets the cookie and redirects.
  if ((m = path.match(/^\/([hs])\/([^/]+)\/([^/]+)$/))) {
    if (!EVENT_ID_RE.test(m[2])) return notFound();
    return stubFor(env, m[2]).fetch(request);
  }
  // /j/<id>?t=<qr>: a scan. Without t it is just the join page shell.
  if ((m = path.match(/^\/j\/([^/]+)$/)) && url.searchParams.has('t')) {
    if (!EVENT_ID_RE.test(m[1])) return notFound();
    return stubFor(env, m[1]).fetch(request);
  }
  // Page shells carry no secrets. Data and actions are behind cookies on /api.
  if ((m = path.match(/^\/([hsj])\/([^/]+)$/))) {
    if (!EVENT_ID_RE.test(m[2])) return notFound();
    return page(env, request, PAGES[m[1]]);
  }
  if ((m = path.match(/^\/api\/([^/]+)\/.+$/))) {
    if (!EVENT_ID_RE.test(m[1])) return json({ ok: false, error: 'not_found' }, 404);
    return stubFor(env, m[1]).fetch(request);
  }

  // Anything else is a plain static asset (wheel.js, qr.js, ui.css, ...).
  return withSecurityHeaders(await env.ASSETS.fetch(request), { html: path.endsWith('.html') });
}

const notFound = () => json({ ok: false, error: 'not_found' }, 404);

async function page(env, request, assetPath) {
  const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), { method: 'GET', headers: request.headers }));
  return withSecurityHeaders(asset, { html: true });
}

// ------------------------------------------------------------------- /new

const newFormPage = (note = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>New event - Wheel Of Who?</title><link rel="stylesheet" href="/ui.css"></head>
<body><main>
<h1>New event</h1>${note}
<form method="post" action="/new">
<p><label>Create key<br><input type="password" name="key" autocomplete="off" required></label></p>
<p><label>Event name (optional)<br><input type="text" name="name" maxlength="60"></label></p>
<p><button type="submit">Create event</button></p>
</form></main></body></html>`;

const linksPage = (name, hostUrl, screenUrl) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Event created - Wheel Of Who?</title><link rel="stylesheet" href="/ui.css"></head>
<body><main>
<h1>${escapeHtml(name)}</h1>
<p>Both links are secret. Anyone holding one can control or watch this event. Send the host link only to the host, and open the projector link only on the projector.</p>
<h2>Host link</h2><p><a href="${escapeHtml(hostUrl)}">${escapeHtml(hostUrl)}</a></p>
<h2>Projector link</h2><p><a href="${escapeHtml(screenUrl)}">${escapeHtml(screenUrl)}</a></p>
<p>This page will not be shown again. Rotating the links from the host console invalidates both.</p>
</main></body></html>`;

async function handleNew(request, env, url) {
  if (!secretIsUsable(env.MASTER_SECRET) || !secretIsUsable(env.CREATE_KEY, MIN_CREATE_KEY)) {
    return json({ ok: false, error: 'not_configured' }, 500);
  }
  if (request.method === 'GET') return html(newFormPage());
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

  // Accept a form post (the page above), a JSON body, or a bearer header (scripts).
  const text = await request.text();
  if (text.length > MAX_NEW_BODY) return json({ ok: false, error: 'body_too_large' }, 413);
  let key = '';
  let name;
  const type = request.headers.get('Content-Type') ?? '';
  try {
    if (type.includes('application/json')) {
      const b = JSON.parse(text || '{}');
      key = typeof b?.key === 'string' ? b.key : '';
      name = b?.name;
    } else {
      const p = new URLSearchParams(text);
      key = p.get('key') ?? '';
      name = p.get('name') || undefined;
    }
  } catch {
    return json({ ok: false, error: 'invalid_body' }, 400);
  }
  const bearer = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  // Slow down guessing: failed attempts are counted per visitor and overall (see new-gate.js).
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  const gate = env.GATE.get(env.GATE.idFromName('new'));
  const allowed = await gate.check(ip);
  if (!allowed.ok) {
    return json({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': String(Math.max(1, Math.ceil(allowed.retryAfterMs / 1000))) });
  }
  if (!constantTimeEqual(bearer || key, env.CREATE_KEY)) {
    await gate.recordFailure(ip);
    return json({ ok: false, error: 'unauthorized' }, 401);
  }

  const eventId = randomToken(9);
  const res = await stubFor(env, eventId).init({ eventId, name });
  if (!res.ok) return json({ ok: false, error: res.error }, res.error === 'exists' ? 500 : 400);

  const [hostToken, screenToken] = await Promise.all([
    deriveLinkToken(env.MASTER_SECRET, eventId, 'host', res.epoch),
    deriveLinkToken(env.MASTER_SECRET, eventId, 'screen', res.epoch),
  ]);
  const hostUrl = `${url.origin}/h/${eventId}/${hostToken}`;
  const screenUrl = `${url.origin}/s/${eventId}/${screenToken}`;
  if ((request.headers.get('Accept') ?? '').includes('application/json') || type.includes('application/json')) {
    return json({ ok: true, eventId, hostUrl, screenUrl }, 201);
  }
  return html(linksPage(res.name, hostUrl, screenUrl), 201);
}
