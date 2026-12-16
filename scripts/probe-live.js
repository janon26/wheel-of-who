#!/usr/bin/env node
// Traffic probe for a deployed site.
//
//   node scripts/probe-live.js https://<your-address> [idle-seconds]
//
// Creates a TEST event, opens a projector page, a host page (with its activity
// log open) and three phone pages in a real browser, lets them sit idle, and reports how many requests
// each page made, which kinds, and how many WebSocket connections opened and
// closed. Then it deletes the test event. Use it to see what a room of devices
// costs against the free daily request limit.
//
// The create key is typed at a hidden prompt (or read from WOW_CREATE_KEY for
// automated runs). It is never printed. Links and tokens are never printed:
// paths are shown with ids replaced by <id>.
//
// Close every other tab on the site before running, or their traffic is mixed in.
// Needs the dev tools from `npm install` and `npx playwright install chromium`.

import { chromium } from 'playwright';
import { client, sleep } from '../integration/harness.js';

const PHONES = 3;

async function askHidden(question) {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal (it asks for the create key without showing it), or set WOW_CREATE_KEY.');
  process.stdout.write(question);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve) => {
    let text = '';
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(text.trim());
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') text = text.slice(0, -1);
        else text += c;
      }
    };
    process.stdin.on('data', onData);
  });
}

const shape = (pathname) => pathname.replace(/\/[A-Za-z0-9_-]{8,}/g, '/<id>');

async function main() {
  const base = (process.argv[2] ?? '').replace(/\/+$/, '');
  const idleSeconds = Number(process.argv[3] ?? 120);
  if (!/^https?:\/\/[^/\s]+$/.test(base) || !(idleSeconds >= 10 && idleSeconds <= 900)) {
    console.error('Usage: node scripts/probe-live.js https://<your-address> [idle-seconds 10-900]');
    process.exit(1);
  }
  const key = process.env.WOW_CREATE_KEY || (await askHidden('Create key (hidden): '));
  const origin = new URL(base).origin;

  const created = await client(base).req('POST', '/new', { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
  if (created.status !== 200 && created.status !== 201) {
    console.error(`Could not create the test event (status ${created.status}). Wrong key, or the site is not configured.`);
    process.exit(1);
  }
  const { eventId, hostUrl, screenUrl } = created.json;
  const hostJar = client(base);
  await hostJar.get(new URL(hostUrl).pathname);
  const screenJar = client(base);
  await screenJar.get(new URL(screenUrl).pathname);

  const browser = await chromium.launch();
  const pages = {};
  const track = (label, page) => {
    const c = (pages[label] = { requests: 0, paths: {}, statuses: {}, sockets: 0, socketsClosed: 0 });
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.origin !== origin) return;
      c.requests++;
      const k = `${r.method()} ${shape(u.pathname)}`;
      c.paths[k] = (c.paths[k] ?? 0) + 1;
    });
    page.on('response', (r) => {
      if (new URL(r.url()).origin === origin) c.statuses[r.status()] = (c.statuses[r.status()] ?? 0) + 1;
    });
    page.on('websocket', (ws) => {
      c.sockets++;
      ws.on('close', () => c.socketsClosed++);
    });
  };
  const open = async (label, url) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    track(label, page);
    await page.goto(url);
    return page;
  };

  try {
    await open('projector', screenUrl);
    const hostPage = await open('host', hostUrl);
    for (let i = 1; i <= PHONES; i++) {
      const token = (await screenJar.get(`/api/${eventId}/state?role=screen`)).json.qr.token;
      await open(`phone${i}`, `${base}/j/${eventId}?t=${token}`);
    }
    // The host opens the activity log, the panel that once made the page ask for it again and again.
    await hostPage.getByText('What has happened so far').click();
    await sleep(4000); // let the pages settle

    const snap = JSON.parse(JSON.stringify(pages));
    console.log(`Pages are open (projector, host, ${PHONES} phones). Sitting idle for ${idleSeconds} s ...`);
    const t0 = Date.now();
    await sleep(idleSeconds * 1000);
    const secs = (Date.now() - t0) / 1000;

    console.log(`\nDuring the ${secs.toFixed(0)} s idle window:`);
    let total = 0;
    let sockets = 0;
    for (const [label, c] of Object.entries(pages)) {
      const dReq = c.requests - snap[label].requests;
      const dSock = c.sockets - snap[label].sockets;
      total += dReq;
      sockets += dSock;
      const paths = {};
      for (const [p, n] of Object.entries(c.paths)) if (n - (snap[label].paths[p] ?? 0)) paths[p] = n - (snap[label].paths[p] ?? 0);
      console.log(`  ${label.padEnd(9)} ${String(dReq).padStart(4)} requests, ${dSock} new sockets   ${Object.keys(paths).length ? JSON.stringify(paths) : ''}`);
    }
    console.log(`  TOTAL ${total} requests, ${sockets} new sockets  =>  ${(total / secs).toFixed(2)} requests/s, ${((total / secs) * 3600).toFixed(0)} an hour for these ${PHONES + 2} pages`);

    console.log('\nSince the pages opened (all of the run):');
    for (const [label, c] of Object.entries(pages)) {
      console.log(`  ${label.padEnd(9)} ${c.requests} requests; sockets opened ${c.sockets}, closed ${c.socketsClosed}; statuses ${JSON.stringify(c.statuses)}`);
    }
  } finally {
    const gone = await hostJar.post(`/api/${eventId}/host/purge`, { confirm: 'DELETE' }).catch(() => null);
    console.log(`\nTest event deleted: ${gone?.status === 200 ? 'yes' : 'NO (delete it from the host console)'}`);
    await browser.close();
  }
}

main().catch((e) => {
  console.error(`Probe failed: ${e.message}`);
  process.exit(1);
});
