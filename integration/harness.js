// Test harness: runs the real Worker + Durable Object under `wrangler dev`
// (workerd, real SQLite) and gives tests a cookie-aware HTTP client and a
// WebSocket client. Dev-only; nothing here ships.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import WebSocket from 'ws';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

export const MASTER_SECRET = 'integration-master-secret-0123456789';
export const CREATE_KEY = 'integration-create-key-0123456789';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start wrangler dev. Pass `persistDir` to reuse state across restarts, and `vars` for extra settings
 * (for example { QR_ROTATE_MS: '8000' } to make the QR code rotate in seconds instead of minutes).
 */
export async function startWorker({ persistDir, vars = {}, anyStatusIsReady = false } = {}) {
  const port = await freePort();
  const inspectorPort = await freePort();
  const ownsDir = !persistDir;
  const persist = persistDir ?? mkdtempSync(join(tmpdir(), 'wow-it-'));
  const args = [
    WRANGLER, 'dev',
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort),
    '--persist-to', persist,
    '--var', `MASTER_SECRET:${MASTER_SECRET}`,
    '--var', `CREATE_KEY:${CREATE_KEY}`,
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  let exited = false;
  child.on('exit', () => (exited = true));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (exited) throw new Error(`wrangler dev exited early:\n${output}`);
    if (Date.now() > deadline) {
      kill(child);
      throw new Error(`wrangler dev did not become ready:\n${output}`);
    }
    try {
      const r = await fetch(`${base}/new`);
      // A Worker started with deliberately weak secrets answers 500 (not configured): it is still up.
      if (r.status === 200 || (anyStatusIsReady && r.status >= 200 && r.status < 600 && r.status !== 502 && r.status !== 503)) break;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }

  return {
    base,
    persist,
    output: () => output,
    async stop() {
      kill(child);
      await sleep(500);
      if (ownsDir) rmSync(persist, { recursive: true, force: true });
    },
  };
}

function kill(child) {
  if (child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

/** A browser-like cookie jar. */
export class Jar {
  cookies = new Map();
  absorb(res) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

/** HTTP client bound to one jar. Never follows redirects, so tests can inspect them. */
export function client(base, jar = new Jar()) {
  async function req(method, path, { json, body, headers = {}, origin } = {}) {
    const h = { ...headers };
    const cookie = jar.header();
    if (cookie) h.Cookie = cookie;
    if (origin !== undefined) h.Origin = origin;
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(base + path, { method, headers: h, body: payload, redirect: 'manual' });
    jar.absorb(res);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, headers: res.headers, text, json: data };
  }
  return {
    jar,
    get: (p, o) => req('GET', p, o),
    post: (p, json, o) => req('POST', p, { json, ...o }),
    req,
  };
}

/** WebSocket that records every message and lets tests wait for one. */
export function openSocket(base, path, jar, { headers = {} } = {}) {
  const url = base.replace('http', 'ws') + path;
  const ws = new WebSocket(url, { headers: { ...(jar ? { Cookie: jar.header() } : {}), ...headers } });
  const messages = [];
  const waiters = [];
  let closed = null;
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString());
    messages.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const closedPromise = new Promise((res) => ws.on('close', (code) => { closed = code; res(code); }));
  const opened = new Promise((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`ws rejected: ${res.statusCode}`), { status: res.statusCode })));
    ws.on('error', reject);
  });
  return {
    ws,
    messages,
    opened,
    closedCode: () => closed,
    /** Resolves with the close code, or null if the socket is still open after timeoutMs. */
    waitClosed: (timeoutMs = 5000) => Promise.race([closedPromise, new Promise((r) => setTimeout(() => r(null), timeoutMs))]),
    /** Resolve with the first message (already received or future) matching pred. */
    waitFor(pred, timeoutMs = 15_000) {
      const seen = messages.find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) { waiters.splice(i, 1); reject(new Error('timed out waiting for websocket message')); }
        }, timeoutMs);
      });
    },
    send: (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o)),
    close: () => ws.close(),
  };
}
