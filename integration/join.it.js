// The phone page in a real mobile-sized Chromium, against the real Worker and
// Durable Object. Set WOW_SHOTS=<folder> to also save screenshots of each state.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { CREATE_KEY, client, sleep, startWorker } from './harness.js';

const require = createRequire(import.meta.url);
const AXE = require.resolve('axe-core');
const SHOTS = process.env.WOW_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let w;
let browser;
before(async () => {
  w = await startWorker();
  browser = await chromium.launch();
}, { timeout: 180_000 });
after(async () => {
  await browser?.close();
  await w?.stop();
});

// ---------------------------------------------------------------- helpers

async function newEvent() {
  const r = await client(w.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
  const { eventId, hostUrl, screenUrl } = r.json;
  const host = client(w.base);
  const screen = client(w.base);
  await host.get(new URL(hostUrl).pathname);
  await screen.get(new URL(screenUrl).pathname);
  return { id: eventId, host, screen };
}

const qrToken = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;
const hostCmd = (ev, cmd, body = {}) => ev.host.post(`/api/${ev.id}/host/${cmd}`, body);
const hostState = async (ev) => (await ev.host.get(`/api/${ev.id}/state?role=host`)).json;

/** Problems a user could not see but a browser reports: script errors and CSP violations. */
function watch(page) {
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (/^Failed to load resource/.test(m.text())) return; // an HTTP 401/404 the page handles on purpose
    problems.push(`console ${m.type()}: ${m.text()}`);
  });
  return problems;
}

async function openPhone(ev, { token, viewport = { width: 390, height: 844 }, scheme = 'light', bypassCSP = false, path } = {}) {
  const ctx = await browser.newContext({ baseURL: w.base, viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme, bypassCSP });
  ctx.setDefaultTimeout(12_000);
  const page = await ctx.newPage();
  const problems = watch(page);
  await page.goto(path ?? `/j/${ev.id}?t=${token ?? (await qrToken(ev))}`);
  return { ctx, page, problems };
}

const fill = async (page, { name, empId, division }) => {
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Employee ID', { exact: true }).fill(empId);
  await page.getByLabel('Division', { exact: true }).selectOption(division);
};
const submit = (page) => page.getByRole('button', { name: 'Sign me up' }).click();
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const bodyText = (page) => page.locator('body').innerText();
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};

async function signUp(ev, person, opts) {
  const p = await openPhone(ev, opts);
  await fill(p.page, person);
  await submit(p.page);
  await heading(p.page, 'You are in!').waitFor();
  return p;
}

const MARK = { name: 'Mark Ross', empId: '00002991', division: 'OR' };
const PRIYA = { name: 'Priya Nair', empId: '00000042', division: 'CSSR' };

// ------------------------------------------------------------------ tests

describe('scanning and the form', () => {
  test('a scan lands on the form with the right fields, and the token leaves the URL', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openPhone(ev);
    await heading(page, 'Join the draw').waitFor();
    assert.equal(new URL(page.url()).pathname, `/j/${ev.id}`);
    assert.equal(new URL(page.url()).search, '', 'the QR token must not stay in the address bar');

    const emp = page.getByLabel('Employee ID', { exact: true });
    assert.equal(await emp.getAttribute('type'), 'text', 'never type=number: it would drop leading zeros');
    assert.equal(await emp.getAttribute('inputmode'), 'numeric');
    assert.equal(await emp.getAttribute('maxlength'), '8');
    assert.equal(await emp.getAttribute('autocomplete'), 'off');

    const options = await page.getByLabel('Division', { exact: true }).locator('option').allTextContents();
    assert.deepEqual(options, ['Choose your division', 'CSSR', 'Inpatient', 'Outpatient', 'OR', 'MedExpress', 'Clinical Pharmacy', 'Warehouse']);
    assert.equal(await page.locator('#event-name').textContent(), '', 'the default event name is not repeated next to the brand');
    await shot(page, '01-form');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the Employee ID keeps its leading zeros all the way to the host', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await signUp(ev, MARK);
    assert.equal(await page.locator('.label').textContent(), 'Mark R.');
    const entry = (await hostState(ev)).view.entries[0];
    assert.equal(entry.empId, '00002991');
    assert.equal(typeof entry.empId, 'string');
    assert.ok(!(await bodyText(page)).includes('00002991'), 'the page never echoes the ID back');
    await shot(page, '02-registered');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('mistakes are caught on the phone, with no request sent', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openPhone(ev);
    let posts = 0;
    page.on('request', (r) => r.method() === 'POST' && posts++);

    await submit(page);
    const errors = await page.locator('.field-error:visible').allTextContents();
    assert.deepEqual(errors, ['Enter your name.', 'Enter your 8-digit Employee ID.', 'Choose your division.']);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'name', 'focus moves to the first problem');
    assert.equal(await page.getByLabel('Name', { exact: true }).getAttribute('aria-invalid'), 'true');
    await shot(page, '03-errors');

    await fill(page, { name: 'Mark Ross', empId: '0000299', division: 'OR' });
    await submit(page);
    assert.deepEqual(await page.locator('.field-error:visible').allTextContents(), ['Your Employee ID must be exactly 8 digits, for example 00002991.']);
    assert.equal(posts, 0);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the server\'s verdict is shown too: a name that is really an ID', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    await fill(page, { name: '12345678', empId: '00002991', division: 'OR' });
    await submit(page);
    await page.locator('.field-error:visible').waitFor();
    assert.match(await page.locator('.field-error:visible').first().textContent(), /looks like an Employee ID/);
    assert.equal(await page.getByLabel('Employee ID', { exact: true }).inputValue(), '00002991', 'what they typed is kept');
    await ctx.close();
  });

  test('"ID already registered" sends them to the host and keeps what they typed', async () => {
    const ev = await newEvent();
    const a = await signUp(ev, MARK);
    const b = await openPhone(ev);
    await fill(b.page, { name: 'Someone Else', empId: '00002991', division: 'CSSR' });
    await submit(b.page);
    await b.page.locator('.field-error:visible').waitFor();
    assert.equal(await b.page.locator('.field-error:visible').textContent(), 'That ID is already registered. Please see the host.');
    assert.equal(await b.page.evaluate(() => document.activeElement.id), 'empId');
    assert.equal(await b.page.getByLabel('Name', { exact: true }).inputValue(), 'Someone Else');
    await shot(b.page, '04-id-taken');
    await a.ctx.close();
    await b.ctx.close();
  });

  test('an expired sign-up time asks them to scan again instead of failing silently', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    await ctx.clearCookies({ name: /^wow_t_/ }); // the 5-minute ticket runs out
    await fill(page, MARK);
    await submit(page);
    await page.locator('.alert:visible').waitFor();
    assert.match(await page.locator('.alert:visible').textContent(), /sign-up time ran out.*scan the QR code/i);
    assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Mark Ross');
    await ctx.close();
  });

  test('pressing Enter submits, and the button cannot be double-pressed', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    let posts = 0;
    page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/register') && posts++);
    await fill(page, MARK);
    await page.getByLabel('Employee ID', { exact: true }).press('Enter');
    await heading(page, 'You are in!').waitFor();
    assert.equal(posts, 1);
    await ctx.close();
  });
});

describe('without a valid scan', () => {
  test('a stale QR code says so, and a bare visit says to scan', async () => {
    const ev = await newEvent();
    const stale = await openPhone(ev, { token: 'not-a-real-token' });
    await heading(stale.page, 'That QR code has expired').waitFor();
    assert.equal(new URL(stale.page.url()).search, '?e=expired');
    await shot(stale.page, '05-expired');
    assert.equal(await stale.page.getByLabel('Name', { exact: true }).count(), 0, 'no form without a scan');

    const bare = await openPhone(ev, { path: `/j/${ev.id}` });
    await heading(bare.page, 'Scan the QR code to join').waitFor();
    await stale.ctx.close();
    await bare.ctx.close();
  });

  test('latecomers after lock see "closed" and never the form', async () => {
    const ev = await newEvent();
    const token = await qrToken(ev);
    const early = await signUp(ev, MARK);
    assert.equal((await hostCmd(ev, 'lock')).status, 200);
    const late = await openPhone(ev, { token });
    await heading(late.page, 'Registration is closed').waitFor();
    assert.equal(await late.page.getByLabel('Name', { exact: true }).count(), 0);
    await shot(late.page, '06-closed');
    await early.ctx.close();
    await late.ctx.close();
  });

  test('an unknown event says so', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev, { path: '/j/zzzzzzzzzzzz' });
    await heading(page, 'This event does not exist').waitFor();
    await ctx.close();
  });
});

describe('untrusted text', () => {
  test('markup in a name is shown as text and never runs', async () => {
    const ev = await newEvent();
    const nasty = '<img src=x onerror=window.__pwned=1>';
    const { ctx, page, problems } = await signUp(ev, { name: nasty, empId: '00002991', division: 'OR' });
    assert.equal(await page.locator('.me-name').textContent(), nasty);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(await page.locator('main img, main script').count(), 0);
    assert.match(await page.locator('.label').textContent(), /^<img /, 'even the short label is plain text');
    await sleep(500);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('a script tag, an ampersand and quotes in a name are inert', async () => {
    const ev = await newEvent();
    const name = '<script>window.__pwned=2</script> & "Q" \'x\'';
    const { ctx, page } = await signUp(ev, { name, empId: '00002991', division: 'OR' });
    assert.equal(await page.locator('.me-name').textContent(), name);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    await ctx.close();
  });

  test('bidi tricks and zero-width characters are stripped before they reach the page', async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, { name: 'Mark ‮sson‬​ Ross', empId: '00002991', division: 'OR' });
    assert.equal(await page.locator('.me-name').textContent(), 'Mark sson Ross');
    await ctx.close();
  });

  test('a long name with no spaces wraps instead of widening the page (320 px phone)', async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, { name: 'W'.repeat(60), empId: '00002991', division: 'Clinical Pharmacy' }, { viewport: { width: 320, height: 640 } });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `page scrolls sideways by ${overflow}px`);
    await shot(page, '07-long-name-320');
    await ctx.close();
  });
});

describe('live updates', () => {
  test('a half-typed form survives other people joining', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    await page.getByLabel('Name', { exact: true }).fill('Priya Na');
    await page.getByLabel('Employee ID', { exact: true }).fill('0000');
    await page.getByLabel('Division', { exact: true }).selectOption('Warehouse');
    await page.getByLabel('Employee ID', { exact: true }).focus();

    // Someone else signs up from another phone.
    const other = client(w.base);
    await other.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
    assert.equal((await other.post(`/api/${ev.id}/register`, MARK)).status, 201);

    await page.getByText('1 person has signed up so far.').waitFor();
    assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Priya Na');
    assert.equal(await page.getByLabel('Employee ID', { exact: true }).inputValue(), '0000');
    assert.equal(await page.getByLabel('Division', { exact: true }).inputValue(), 'Warehouse');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'empId', 'focus was not stolen');
    await ctx.close();
  });

  test('other people joining updates the count but does not rebuild (or re-animate) the status box', async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, MARK);
    const statusBox = await page.locator('.status').elementHandle();
    await page.waitForFunction(() => document.getAnimations().length === 0);

    const other = client(w.base);
    await other.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
    assert.equal((await other.post(`/api/${ev.id}/register`, PRIYA)).status, 201);
    await page.getByText('2 people have signed up so far.').waitFor();

    assert.equal(await statusBox.evaluate((n) => n.isConnected), true, 'the same element is still in the page');
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0, 'nothing started animating');
    await ctx.close();
  });

  test('when the host edits the division list, the form follows and keeps a still-valid choice', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    await page.getByLabel('Division', { exact: true }).selectOption('OR');
    assert.equal((await hostCmd(ev, 'divisions', { divisions: ['OR', 'Float Pool'] })).status, 200);
    await page.getByLabel('Division', { exact: true }).locator('option', { hasText: 'Float Pool' }).waitFor({ state: 'attached' });
    assert.deepEqual(await page.getByLabel('Division', { exact: true }).locator('option').allTextContents(), ['Choose your division', 'OR', 'Float Pool']);
    assert.equal(await page.getByLabel('Division', { exact: true }).inputValue(), 'OR');
    await ctx.close();
  });

  test('edit until lock, then the page freezes by itself', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await signUp(ev, { name: 'Mark Rosss', empId: '00002991', division: 'OR' });
    await page.getByRole('button', { name: 'Edit my details' }).click();
    await heading(page, 'Edit my details').waitFor();
    assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Mark Rosss');
    assert.equal(await page.getByLabel('Employee ID', { exact: true }).inputValue(), '00002991', 'the ID comes back with its leading zeros');
    await shot(page, '08-edit');

    await page.getByLabel('Name', { exact: true }).fill('Mark Ross');
    await page.getByLabel('Division', { exact: true }).selectOption('Inpatient');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await heading(page, 'You are in!').waitFor();
    assert.equal(await page.locator('.me-name').textContent(), 'Mark Ross');
    assert.equal(await page.locator('.me-division').textContent(), 'Inpatient');
    assert.equal((await hostState(ev)).view.entries[0].name, 'Mark Ross');

    // Cancel works too.
    await page.getByRole('button', { name: 'Edit my details' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await heading(page, 'You are in!').waitFor();

    // The host locks while the page is open: no reload needed.
    assert.equal((await hostCmd(ev, 'lock')).status, 200);
    await page.getByText('The list is locked').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Edit my details' }).isVisible(), false);
    await shot(page, '09-locked');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('locking while someone is mid-edit takes them back to the status view', async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, MARK);
    await page.getByRole('button', { name: 'Edit my details' }).click();
    await page.getByLabel('Name', { exact: true }).waitFor();
    await hostCmd(ev, 'lock');
    await page.getByText('The list is locked').waitFor();
    assert.equal(await page.getByLabel('Name', { exact: true }).count(), 0);
    await ctx.close();
  });

  test('a removed and banned phone is told so, live', async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, MARK);
    const entry = (await hostState(ev)).view.entries[0];
    assert.equal((await hostCmd(ev, 'remove', { entryId: entry.id, reason: 'ID checked at the door: not theirs' })).status, 200);
    await heading(page, 'This phone cannot sign up').waitFor();
    await shot(page, '10-banned');
    await ctx.close();
  });

  test('the draw: spinning, then the winner is revealed only at the end, and the winner is told', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const mark = await signUp(ev, MARK);
    const priya = await signUp(ev, PRIYA);
    assert.equal((await hostCmd(ev, 'lock')).status, 200);
    await mark.page.getByText('The list is locked').waitFor();

    const spin = await hostCmd(ev, 'spin');
    assert.equal(spin.status, 200);
    const winnerName = spin.json.draw.name;
    const [winner, loser] = winnerName === 'Mark Ross' ? [mark, priya] : [priya, mark];
    const loserName = winnerName === 'Mark Ross' ? 'Priya Nair' : 'Mark Ross';

    await loser.page.getByText('The wheel is spinning').waitFor();
    await sleep(1500);
    assert.ok(!(await bodyText(loser.page)).includes(winnerName), 'no spoiler while the wheel is turning');
    assert.equal(await winner.page.getByText('That is you!').count(), 0);
    await shot(loser.page, '11-spinning');

    // At the end of the animation (~9.5 s after the spin) both phones learn the winner.
    await loser.page.getByText('The wheel has stopped').waitFor({ timeout: 20_000 });
    assert.ok((await bodyText(loser.page)).includes(winnerName));
    assert.ok(!(await bodyText(loser.page)).includes('Show your ID card'), 'only the winner is told to show ID');
    await winner.page.getByText('That is you!').waitFor({ timeout: 20_000 });
    assert.match(await winner.page.locator('.status').textContent(), /Show your ID card to the host/);
    await shot(winner.page, '12-you-won');

    // Confirmed: it moves to the list of winners.
    assert.equal((await hostCmd(ev, 'resolve', { resolution: 'confirmed' })).status, 200);
    await loser.page.getByRole('heading', { name: 'Drawn so far' }).waitFor();
    assert.match(await loser.page.locator('.winners li').first().textContent(), new RegExp(`${winnerName}.*`));
    assert.ok((await bodyText(loser.page)).includes(loserName));
    assert.deepEqual(mark.problems.concat(priya.problems), []);
    await mark.ctx.close();
    await priya.ctx.close();
  });

  test('losing the connection shows "Reconnecting" and catches up afterwards', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await signUp(ev, MARK);

    // Take control of the page's WebSocket: let it connect, then cut it and refuse new ones for a while.
    let blocked = false;
    let current = null;
    await page.routeWebSocket(/\/ws\?role=phone/, (ws) => {
      if (blocked) {
        ws.close();
        return;
      }
      ws.connectToServer();
      current = ws;
    });
    await page.reload();
    await heading(page, 'You are in!').waitFor();
    await sleep(500);
    assert.ok(current, 'the page opened its live connection');

    blocked = true;
    await current.close();
    await page.getByText('Reconnecting').waitFor({ timeout: 10_000 });
    await shot(page, '13-reconnecting');

    assert.equal((await hostCmd(ev, 'lock')).status, 200); // happens while the phone is cut off
    blocked = false;
    await page.getByText('The list is locked').waitFor({ timeout: 30_000 });
    await page.getByText('Reconnecting').waitFor({ state: 'hidden' });
    await ctx.close();
  });
});

describe('accessibility', () => {
  async function axeViolations(page) {
    await page.waitForFunction(() => document.getAnimations().length === 0); // a half-faded box fails contrast checks
    await page.addScriptTag({ path: AXE });
    return page.evaluate(async () => {
      const r = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } });
      return r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
    });
  }

  for (const scheme of ['light', 'dark']) {
    test(`no accessibility violations on any screen (${scheme} theme)`, async () => {
      const ev = await newEvent();
      // bypassCSP only so the test can inject the checker; the CSP itself is tested everywhere else.
      const opts = { scheme, bypassCSP: true };
      const stale = await openPhone(ev, { ...opts, token: 'bogus' });
      await heading(stale.page, 'That QR code has expired').waitFor();
      assert.deepEqual(await axeViolations(stale.page), [], 'expired screen');

      const p = await openPhone(ev, opts);
      await heading(p.page, 'Join the draw').waitFor();
      assert.deepEqual(await axeViolations(p.page), [], 'empty form');
      await submit(p.page);
      await p.page.locator('.field-error:visible').first().waitFor();
      assert.deepEqual(await axeViolations(p.page), [], 'form with errors');
      await shot(p.page, `14-form-errors-${scheme}`);

      await fill(p.page, MARK);
      await submit(p.page);
      await heading(p.page, 'You are in!').waitFor();
      assert.deepEqual(await axeViolations(p.page), [], 'registered');
      await shot(p.page, `15-registered-${scheme}`);

      await p.page.getByRole('button', { name: 'Edit my details' }).click();
      await heading(p.page, 'Edit my details').waitFor();
      assert.deepEqual(await axeViolations(p.page), [], 'edit form');

      await hostCmd(ev, 'lock');
      await p.page.getByRole('heading', { name: 'You are in!' }).waitFor();
      assert.deepEqual(await axeViolations(p.page), [], 'locked');
      await stale.ctx.close();
      await p.ctx.close();
    });
  }

  test('the whole form works from the keyboard alone, in reading order', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev);
    const order = [];
    await page.getByLabel('Name', { exact: true }).focus();
    for (let i = 0; i < 4; i++) {
      order.push(await page.evaluate(() => document.activeElement.id || document.activeElement.tagName));
      await page.keyboard.press('Tab');
    }
    assert.deepEqual(order, ['name', 'empId', 'division', 'BUTTON']);
    await ctx.close();
  });

  test('text and controls stay readable at 200% text size', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openPhone(ev, { viewport: { width: 390, height: 844 } });
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `sideways scroll by ${overflow}px at 200% text`);
    await ctx.close();
  });
});
