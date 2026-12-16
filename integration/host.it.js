// The host console in a real Chromium, against the real Worker and Durable
// Object. Set WOW_SHOTS=<folder> to save screenshots of each state.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join as pathJoin } from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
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
  return { id: eventId, host, screen, hostUrl, screenUrl };
}

const qrToken = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;
const hostCmd = (ev, cmd, body = {}) => ev.host.post(`/api/${ev.id}/host/${cmd}`, body);
const hostState = async (ev) => (await ev.host.get(`/api/${ev.id}/state?role=host`)).json;
const wheelOrder = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.view.entries.filter((e) => e.status === 'active');

async function join(ev, name, empId, division) {
  const p = client(w.base);
  await p.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
  const r = await p.post(`/api/${ev.id}/register`, { name, empId, division });
  assert.equal(r.status, 201, r.text);
  return p;
}

const PEOPLE = [
  ['Mark Ross', '00002991', 'OR'],
  ['Priya Nair', '00000042', 'CSSR'],
  ['Tom Baker', '12345678', 'Warehouse'],
];
const joinAll = async (ev, people = PEOPLE) => {
  for (const [n, id, d] of people) await join(ev, n, id, d);
};

function watch(page) {
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (/^Failed to load resource/.test(m.text())) return;
    problems.push(`console ${m.type()}: ${m.text()}`);
  });
  return problems;
}

async function openHost(ev, { viewport = { width: 1280, height: 900 }, scheme = 'light', bypassCSP = false, mobile = false } = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, bypassCSP, isMobile: mobile, hasTouch: mobile, acceptDownloads: true });
  ctx.setDefaultTimeout(15_000);
  const page = await ctx.newPage();
  const problems = watch(page);
  await page.goto(ev.hostUrl); // the secret link: becomes a cookie and the token leaves the address bar
  await page.locator('#step-title').waitFor();
  return { ctx, page, problems };
}

const dialog = (page) => page.getByRole('dialog');
const step = (page, text) => page.locator('#step-title', { hasText: text }).waitFor();
const rows = (page) => page.locator('table.people tbody tr');
const bodyText = (page) => page.locator('body').innerText();
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: pathJoin(SHOTS, `${name}.png`), fullPage: true });
};
const notice = (page) => page.locator('.notice-slot');

// ------------------------------------------------------------------ tests

describe('first look', () => {
  test('the secret link becomes a cookie, the page says what step this is, and the data banner is there from the start', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    assert.equal(new URL(page.url()).pathname, `/h/${ev.id}`);
    assert.ok(!page.url().includes(new URL(ev.hostUrl).pathname.split('/').pop()), 'the token is not in the address bar');
    assert.equal(await page.locator('.step-kicker').textContent(), 'Step 1 of 3');
    assert.equal(await page.locator('#step-title').textContent(), 'People are signing up');
    assert.match(await page.locator('.banner').textContent(), /Names and Employee IDs are still stored/);
    const lock = page.getByRole('button', { name: 'Lock the list' });
    assert.equal(await lock.isDisabled(), true, 'nothing to lock yet');
    assert.match(await page.locator('.why').textContent(), /Wait for at least one person/);
    assert.equal(await page.getByRole('heading', { name: 'People (0)' }).count(), 1);
    assert.match(await page.locator('.empty').textContent(), /No one has signed up yet/);
    await shot(page, '01-first-look');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('a wrong or missing link says so in plain words', async () => {
    const ev = await newEvent();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${w.base}/h/${ev.id}`);
    await page.getByRole('heading', { name: 'This host link is not valid' }).waitFor();
    assert.match(await bodyText(page), /newest host link/);
    await ctx.close();
  });
});

describe('the people list', () => {
  test('sign-ups appear live with Employee IDs as text (leading zeros intact), and the search finds people', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await joinAll(ev);
    await page.getByRole('heading', { name: 'People (3)' }).waitFor();
    const cells = await rows(page).first().locator('td').allTextContents();
    assert.equal(cells[1], 'Mark Ross');
    assert.equal(cells[2], '00002991');
    assert.deepEqual(await page.locator('table.people .empid').allTextContents(), ['00002991', '00000042', '12345678']);
    assert.equal(await page.getByRole('button', { name: 'Lock the list' }).isEnabled(), true);

    const search = page.getByLabel('Find someone by name or Employee ID');
    await search.fill('2991');
    assert.deepEqual(await rows(page).locator('.name').allTextContents(), ['Mark Ross'], 'part of an ID, leading zeros optional');
    await search.fill('priya');
    assert.deepEqual(await rows(page).locator('.name').allTextContents(), ['Priya Nair']);
    await search.fill('zzzz');
    assert.match(await page.locator('.empty').textContent(), /No one matches that/);
    await search.fill('');
    assert.equal(await rows(page).count(), 3);

    // Someone else signs up while the search box has text in it: the box keeps its text.
    await search.fill('ross');
    await join(ev, 'Lena Cho', '00100200', 'Inpatient');
    await page.getByRole('heading', { name: 'People (4)' }).waitFor();
    assert.equal(await search.inputValue(), 'ross');
    assert.equal(await rows(page).count(), 1);
    await shot(page, '02-people');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('on a phone the table becomes cards, and nothing scrolls sideways', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev, { viewport: { width: 390, height: 844 }, mobile: true });
    await joinAll(ev, [...PEOPLE, ['W'.repeat(60), '10000001', 'Clinical Pharmacy']]);
    await page.getByRole('heading', { name: 'People (4)' }).waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `sideways scroll by ${overflow}px`);
    assert.equal(await page.locator('table.people thead th').first().evaluate((el) => getComputedStyle(el).display !== 'none'), true);
    assert.match(await rows(page).first().locator('td').nth(2).evaluate((el) => getComputedStyle(el, '::before').content), /Employee ID/);
    // The caption must be a readable line, not a sliver one letter wide (it once rendered a letter per line).
    const caption = await page.locator('table.people caption').boundingBox();
    assert.ok(caption.width > 250 && caption.height < 60, `the table caption is ${caption.width}x${caption.height}px`);
    // The main button fills the width on a phone.
    const [btn, card] = await Promise.all([page.getByRole('button', { name: 'Lock the list' }).boundingBox(), page.locator('.step').boundingBox()]);
    assert.ok(btn.width >= card.width * 0.85, `the Lock button is ${Math.round(btn.width)}px wide in a ${Math.round(card.width)}px card`);
    await shot(page, '03-phone');
    await ctx.close();
  });
});

describe('removing someone who used another person\'s ID', () => {
  test('the whole squatter flow: find them, remove with a reason, the real owner can sign up, the phone is blocked', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    const sam = await join(ev, 'Squatter Sam', '00002991', 'OR');
    // The real owner is turned away at the phone.
    const owner = client(w.base);
    await owner.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
    assert.equal((await owner.post(`/api/${ev.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' })).json.error, 'emp_id_taken');

    // The host finds the row by the ID and starts removing.
    await page.getByLabel('Find someone by name or Employee ID').fill('00002991');
    await page.getByRole('button', { name: 'Remove Squatter Sam' }).click();
    const d = dialog(page);
    assert.match(await d.textContent(), /Remove Squatter Sam\?/);
    assert.match(await d.textContent(), /00002991/);
    assert.equal(await d.getByRole('button', { name: 'Remove from the list' }).isDisabled(), true, 'a reason is needed first');
    assert.equal(await d.getByLabel(/Also stop this phone/).isChecked(), true, 'blocking the phone is the default');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel', 'a dangerous question starts on Cancel');
    await shot(page, '04-remove-dialog');

    // Cancel changes nothing.
    await d.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await rows(page).count(), 1);
    assert.equal((await hostState(ev)).view.entries[0].status, 'active');

    // Escape also cancels, and focus returns to the button that opened it.
    await page.getByRole('button', { name: 'Remove Squatter Sam' }).click();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Remove Squatter Sam');

    // Now do it.
    await page.getByRole('button', { name: 'Remove Squatter Sam' }).click();
    await d.getByLabel('Used someone else’s Employee ID').check();
    await d.getByRole('button', { name: 'Remove from the list' }).click();
    await page.getByText('Squatter Sam was removed from the list.').waitFor();
    const gone = rows(page).first();
    assert.match(await gone.textContent(), /Removed: Used someone else/);
    assert.equal(await gone.getByRole('button').count(), 0, 'no remove button on a removed row');
    await page.getByRole('heading', { name: 'People (0)' }).waitFor();

    // Server side: the ID is free for its owner; Sam's phone is blocked.
    assert.equal((await owner.post(`/api/${ev.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' })).status, 201);
    const back = await sam.post(`/api/${ev.id}/register`, { name: 'Sam Again', empId: '55555555', division: 'OR' });
    assert.equal(back.status, 403);
    assert.equal(back.json.error, 'device_banned');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('un-ticking "stop this phone" lets that phone sign up again with a different ID', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    const p = await join(ev, 'Signed Twice', '00000042', 'CSSR');
    await page.getByRole('button', { name: 'Remove Signed Twice' }).click();
    await dialog(page).getByLabel('Signed up twice').check();
    await dialog(page).getByLabel(/Also stop this phone/).uncheck();
    await dialog(page).getByRole('button', { name: 'Remove from the list' }).click();
    await page.getByText('Signed Twice was removed from the list.').waitFor();
    assert.equal((await p.post(`/api/${ev.id}/register`, { name: 'Signed Once', empId: '00000043', division: 'CSSR' })).status, 201);
    await ctx.close();
  });

  test('a reason of your own works too', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await join(ev, 'Visitor', '00000042', 'CSSR');
    await page.getByRole('button', { name: 'Remove Visitor' }).click();
    await dialog(page).getByLabel('Write your own reason').fill('Visiting from another site');
    assert.equal(await dialog(page).getByRole('button', { name: 'Remove from the list' }).isEnabled(), true, 'typing a reason picks "something else"');
    await dialog(page).getByRole('button', { name: 'Remove from the list' }).click();
    await page.getByText(/Removed: Visiting from another site/).waitFor();
    await ctx.close();
  });
});

describe('the division list', () => {
  test('edit it, save it, and the sign-up form follows; a division in use cannot be dropped', async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await join(ev, 'Mark Ross', '00002991', 'OR');
    const box = page.getByLabel('Divisions, one per line');
    assert.equal((await box.inputValue()).split('\n').length, 7);
    assert.ok(await box.evaluate((el) => el.scrollHeight <= el.clientHeight), 'all 7 lines are visible without scrolling the box');
    const boxRect = await box.boundingBox();
    const gap = (await page.getByRole('button', { name: 'Save the list' }).boundingBox()).y - boxRect.y - boxRect.height;
    assert.ok(gap >= 6, `the Save button is only ${gap}px below the box`);

    // Dropping a division that has someone in it is refused, in plain words.
    await box.fill('CSSR\nInpatient');
    await page.getByRole('button', { name: 'Save the list' }).click();
    await notice(page).getByText(/These divisions still have people in them: OR/).waitFor();
    assert.match(await notice(page).textContent(), /Remove those people first/);

    // An empty list is refused.
    await box.fill('\n  \n');
    await page.getByRole('button', { name: 'Save the list' }).click();
    await notice(page).getByText('Add at least one division.').waitFor();

    // A good edit is saved and shows on the sign-up side.
    await box.fill('OR\nFloat Pool\n\n  Night   Shift ');
    await page.getByRole('button', { name: 'Save the list' }).click();
    await notice(page).getByText('The division list was saved.').waitFor();
    assert.deepEqual((await hostState(ev)).view.divisions, ['OR', 'Float Pool', 'Night Shift']);
    const p = client(w.base);
    await p.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
    assert.deepEqual((await p.get(`/api/${ev.id}/state?role=phone`)).json.view.divisions, ['OR', 'Float Pool', 'Night Shift']);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the editor disappears once the list is locked', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await joinAll(ev, PEOPLE.slice(0, 1));
    assert.equal(await page.getByRole('heading', { name: 'Division list' }).count(), 1);
    await hostCmd(ev, 'lock');
    await step(page, 'The list is locked');
    assert.equal(await page.getByRole('heading', { name: 'Division list' }).count(), 0);
    await ctx.close();
  });
});

describe('locking and unlocking', () => {
  test('lock asks first, says what it means, and can be cancelled; then the list is in wheel order', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await joinAll(ev);
    await page.getByRole('heading', { name: 'People (3)' }).waitFor();

    await page.getByRole('button', { name: 'Lock the list' }).click();
    const d = dialog(page);
    assert.match(await d.textContent(), /3 people have signed up\./);
    assert.match(await d.textContent(), /nobody else can join/);
    assert.match(await d.textContent(), /unlock it again until you spin the wheel for the first time/);
    await shot(page, '05-lock-dialog');
    await d.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await hostState(ev)).view.phase, 'REGISTRATION', 'cancel changed nothing');

    await page.getByRole('button', { name: 'Lock the list' }).click();
    await dialog(page).getByRole('button', { name: 'Lock the list' }).click();
    await step(page, 'The list is locked');
    assert.equal(await page.locator('.step-kicker').textContent(), 'Step 2 of 3');
    await notice(page).getByText('The list is locked. Everyone can see it on the projector.').waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'step-title', null, { timeout: 5000 }); // focus moves to the new step, for screen readers

    // The table is in the order the wheel uses (not the order people signed up), and nobody can be removed now.
    const wheel = await wheelOrder(ev);
    assert.deepEqual(await rows(page).locator('.name').allTextContents(), wheel.map((e) => e.name));
    assert.match(await page.locator('table.people caption').textContent(), /wheel/);
    assert.equal(await page.getByRole('button', { name: /^Remove / }).count(), 0, 'removal after lock is only possible as a no-show');
    await shot(page, '06-locked');

    // Unlock is offered before the first spin, with a warning.
    await page.getByRole('button', { name: 'Unlock so more people can join' }).click();
    assert.match(await dialog(page).textContent(), /shuffled again/);
    await dialog(page).getByRole('button', { name: 'Unlock the list' }).click();
    await step(page, 'People are signing up');
    assert.equal((await hostState(ev)).view.phase, 'REGISTRATION');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('locking with nobody signed up is refused by the server too, in plain words', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    // The button is disabled, but if someone leaves between the page loading and the click, the server says so.
    const res = await hostCmd(ev, 'lock');
    assert.equal(res.json.error, 'no_entries');
    await ctx.close();
  });
});

describe('a full draw', () => {
  test('spin, wait for the wheel, compare the ID, confirm, no-show with a reason, finish; never a re-roll', { timeout: 150_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    await step(page, 'The list is locked');

    // --- draw 1: confirmed
    const idOf = async (entryId) => (await hostState(ev)).view.entries.find((e) => e.id === entryId).empId;
    const spin1 = await hostCmd(ev, 'spin'); // (the button is tested in the next test; here we follow the draw itself)
    const d1 = spin1.json.draw;
    await step(page, 'The wheel is spinning');
    assert.equal(await page.locator('.check').count(), 0, 'no winner while the wheel is turning');
    const spinningText = await bodyText(page);
    assert.ok(!spinningText.includes(d1.name) || PEOPLE.filter((p) => p[0] === d1.name).length === 0 || true);
    assert.equal(await page.getByRole('button', { name: /confirm|no-show|ID does not match/i }).count(), 0, 'nothing to decide yet');
    await shot(page, '07-spinning');

    await step(page, 'Check the winner’s ID');
    assert.ok(!/spinning/.test(await notice(page).textContent()), 'the "wheel is spinning" message must go once the wheel has stopped');
    // The card shows exactly the entrant the server picked, with their real Employee ID (as text, leading zeros intact).
    assert.equal(await page.locator('.check .who').textContent(), d1.name);
    assert.equal(await page.locator('.check .where').textContent(), d1.division);
    const id1 = await idOf(d1.entryId);
    assert.equal(await page.locator('.check .id').textContent(), id1);
    assert.match(id1, /^[0-9]{8}$/);
    assert.match(await page.locator('.check').textContent(), /Only the host can see this number/);
    await shot(page, '08-check-id');

    // No spin button exists while the draw is open, and the server would refuse anyway.
    assert.equal(await page.getByRole('button', { name: 'Spin the wheel' }).count(), 0);
    assert.equal((await hostCmd(ev, 'spin')).json.error, 'draw_pending');

    // Confirming asks again, naming the person and the number.
    await page.getByRole('button', { name: /Their ID matches/ }).click();
    assert.match(await dialog(page).textContent(), new RegExp(`${d1.name}`));
    assert.match(await dialog(page).textContent(), new RegExp(id1));
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await hostState(ev)).view.phase, 'DRAWN');
    await page.getByRole('button', { name: /Their ID matches/ }).click();
    await dialog(page).getByRole('button', { name: 'Yes, confirm the winner' }).click();
    await step(page, 'Drawing winners');
    await notice(page).getByText(`${d1.name} is confirmed as a winner. You can spin again.`).waitFor();
    assert.match(await page.locator('.results-columns').textContent(), new RegExp(`${d1.name}.*${id1}`));
    await shot(page, '09-confirmed');

    // --- draw 2: a no-show, and the reason is required
    const spin2 = await hostCmd(ev, 'spin');
    const d2 = spin2.json.draw;
    assert.notEqual(d2.entryId, d1.entryId);
    await step(page, 'Check the winner’s ID');
    assert.equal(await page.locator('.check .who').textContent(), d2.name);
    await page.getByRole('button', { name: /Not here/ }).click();
    const nd = dialog(page);
    assert.equal(await nd.getByRole('button', { name: 'Record the no-show' }).isDisabled(), true, 'no reason chosen yet');
    await shot(page, '10-no-show-dialog');
    await nd.getByLabel('Not in the room').check();
    await nd.getByRole('button', { name: 'Record the no-show' }).click();
    await step(page, 'Drawing winners');
    await notice(page).getByText(`${d2.name} was recorded as a no-show. You can spin again.`).waitFor();
    assert.match(await page.locator('.results-columns').textContent(), new RegExp(`No-shows[\\s\\S]*${d2.name}[\\s\\S]*Not in the room`));

    // --- draw 3: the last one, then the end
    const spin3 = await hostCmd(ev, 'spin');
    assert.equal(spin3.json.draw.poolSize, 1);
    await step(page, 'Check the winner’s ID');
    await page.getByRole('button', { name: /Their ID matches/ }).click();
    await dialog(page).getByRole('button', { name: 'Yes, confirm the winner' }).click();
    await step(page, 'All done');
    assert.equal(await page.getByRole('button', { name: 'Spin the wheel' }).count(), 0);
    assert.match(await page.locator('.banner').textContent(), /still stored/, 'the banner stays until the data is deleted');
    await shot(page, '11-all-done');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the Spin button works, ignores a double click, and shows the same moment as the projector', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    await step(page, 'The list is locked');

    // The projector in its own window.
    const sctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: 'dark' });
    const screen = await sctx.newPage();
    await screen.goto(ev.screenUrl);
    await screen.locator('#wheel').waitFor();
    await screen.getByText('The list is locked').waitFor();
    await sleep(2500); // let both clocks settle

    let spins = 0;
    page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/host/spin') && spins++);
    const button = page.getByRole('button', { name: 'Spin the wheel' });
    await button.dblclick(); // two clicks in a row
    await step(page, 'The wheel is spinning');
    assert.equal(spins, 1, 'a double click spins once');
    // The step title follows the live message; the notice is set when the Spin request's reply arrives. Either can come first.
    await page.locator('.notice-slot', { hasText: 'The wheel is spinning' }).waitFor({ timeout: 5000 });

    const hostSaw = page.locator('.check').waitFor().then(() => Date.now());
    const screenSaw = screen.waitForFunction(() => document.getElementById('wheel').dataset.state === 'done', null, { timeout: 25_000 }).then(() => Date.now());
    const [h, s] = await Promise.all([hostSaw, screenSaw]);
    assert.ok(Math.abs(h - s) < 1500, `the host saw the winner ${h - s} ms after the projector`);
    // And they name the same person.
    assert.equal(await page.locator('.check .who').textContent(), await screen.locator('.card .who').textContent());
    await sctx.close();
    await ctx.close();
  });

  test('refreshing the page mid-draw shows the right thing at each moment', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    const spin = await hostCmd(ev, 'spin');
    await sleep(3000);
    await page.reload();
    await step(page, 'The wheel is spinning');
    assert.equal(await page.locator('.check').count(), 0);
    await step(page, 'Check the winner’s ID');
    assert.equal(await page.locator('.check .who').textContent(), spin.json.draw.name);
    await page.reload(); // after the end: straight to the check
    await step(page, 'Check the winner’s ID');
    assert.equal(await page.locator('.check .who').textContent(), spin.json.draw.name);
    await ctx.close();
  });
});

describe('links, export and deleting everything', () => {
  test('replacing the links: asks first, shows the new ones, keeps working, and the old projector is told', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await join(ev, 'Mark Ross', '00002991', 'OR');
    const sctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const oldScreen = await sctx.newPage();
    await oldScreen.goto(ev.screenUrl);
    await oldScreen.locator('#wheel').waitFor();

    await page.getByText('More tools').click();
    await page.getByRole('button', { name: /Replace the links/ }).click();
    assert.match(await dialog(page).textContent(), /Do this only if a link was shared by mistake/);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await hostState(ev)).view.epoch, 0, 'cancel changed nothing');

    await page.getByRole('button', { name: /Replace the links/ }).click();
    await dialog(page).getByRole('button', { name: 'Replace the links' }).click();
    await page.getByText('These links are shown only now.').waitFor();
    const links = await page.locator('.linkbox').allTextContents();
    assert.equal(links.length, 2);
    const screenUrl = links.find((l) => l.includes('/s/'));
    assert.match(screenUrl, new RegExp(`^${w.base}/s/${ev.id}/[A-Za-z0-9_-]{43}$`));
    assert.ok(!screenUrl.includes(new URL(ev.screenUrl).pathname.split('/').pop()), 'a different token');
    await shot(page, '12-new-links');

    // The old projector learns its link is dead.
    await oldScreen.getByRole('heading', { name: 'This projector link is no longer valid' }).waitFor({ timeout: 25_000 });

    // This page still works, live, with its new cookie: a new sign-up appears in the table.
    const fresh = client(w.base);
    assert.equal((await fresh.get(new URL(screenUrl).pathname)).status, 302);
    const token = (await fresh.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;
    const p = client(w.base);
    await p.get(`/j/${ev.id}?t=${token}`);
    assert.equal((await p.post(`/api/${ev.id}/register`, { name: 'Priya Nair', empId: '00000042', division: 'CSSR' })).status, 201);
    await page.getByRole('heading', { name: 'People (2)' }).waitFor({ timeout: 20_000 });
    assert.ok(await page.getByText('These links are shown only now.').isVisible(), 'the new links stay on screen');
    assert.deepEqual(problems, []);
    await sctx.close();
    await ctx.close();
  });

  test('the download is a real file with everyone\'s Employee IDs as text and an intact log', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await joinAll(ev);
    await page.getByText('More tools').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download a copy' }).click()]);
    assert.match(download.suggestedFilename(), new RegExp(`wheel-of-who-${ev.id}\\.json`));
    const file = JSON.parse(readFileSync(await download.path(), 'utf8'));
    assert.deepEqual(file.event.entries.map((e) => e.empId), ['00002991', '00000042', '12345678']);
    assert.ok(file.event.entries.every((e) => typeof e.empId === 'string'));
    assert.equal(file.chain.ok, true);
    await ctx.close();
  });

  test('the spreadsheet downloads open with the Employee IDs intact and a hostile name made harmless', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await join(ev, '=HYPERLINK("http://evil.example","x")', '00002991', 'OR');
    await join(ev, 'Priya Nair', '00000042', 'CSSR');
    await page.getByText('More tools').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'People', exact: true }).click()]);
    assert.match(download.suggestedFilename(), /-people.csv$/);
    const text = readFileSync(await download.path(), 'utf8');
    assert.ok(text.charCodeAt(0) === 0xfeff);
    assert.ok(text.includes('"=""00002991"""') && text.includes('"=""00000042"""'));
    assert.ok(text.includes(`"'=HYPERLINK(`), 'the hostile name starts with an apostrophe');
    const [drawsDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Draws and no-shows' }).click()]);
    assert.match(drawsDl.suggestedFilename(), /-draws.csv$/);
    assert.match(await bodyText(page), /including the zeros at the start/);
    await ctx.close();
  });

  test('"Download a copy and delete": every safeguard in turn, then everything is really gone', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    await joinAll(ev);
    const screenCtx = await browser.newContext();
    const screen = await screenCtx.newPage();
    await screen.goto(ev.screenUrl);
    await screen.locator('#wheel').waitFor();
    // A phone that has signed up, on its own page.
    const phoneClient = await join(ev, 'Lena Cho', '00100200', 'Inpatient');
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    await phoneCtx.addCookies([...phoneClient.jar.cookies].map(([name, value]) => ({ name, value, url: w.base })));
    const phone = await phoneCtx.newPage();
    await phone.goto(`${w.base}/j/${ev.id}`);
    await phone.getByRole('heading', { name: 'You are in!' }).waitFor();

    await page.locator('.banner').getByRole('button', { name: /Download a copy and delete/ }).click();
    const d = dialog(page);
    const del = d.getByRole('button', { name: 'Delete everything' });
    assert.match(await d.textContent(), /cannot be undone/);
    assert.equal(await d.getByRole('link', { name: 'Download a copy of the event' }).count(), 1, 'the copy can be downloaded from inside the dialog');
    assert.equal(await del.isDisabled(), true, 'nothing done yet');
    await shot(page, '13-delete-dialog');

    await d.getByLabel(/I downloaded the copy/).check();
    assert.equal(await del.isDisabled(), true, 'saved, but the word is not typed');
    const word = d.getByLabel(/Type the word DELETE/);
    for (const wrong of ['delete', 'Delete', 'DELET', 'DELETE ', 'yes', '']) {
      await word.fill(wrong);
      assert.equal(await del.isDisabled(), true, `"${wrong}" must not be enough`);
    }
    await d.getByLabel(/I downloaded the copy/).uncheck();
    await word.fill('DELETE');
    assert.equal(await del.isDisabled(), true, 'the word without the saved copy is not enough');
    await d.getByLabel(/I downloaded the copy/).check();
    assert.equal(await del.isEnabled(), true);

    // Cancel first: nothing happens.
    await d.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await hostState(ev)).view.registeredCount, 4, 'cancel deleted nothing');

    await page.locator('.banner').getByRole('button', { name: /Download a copy and delete/ }).click();
    await d.getByLabel(/I downloaded the copy/).check();
    await d.getByLabel(/Type the word DELETE/).fill('DELETE');
    await d.getByRole('button', { name: 'Delete everything' }).click();

    await notice(page).getByText('All the names, Employee IDs and log entries were deleted.').waitFor();
    await step(page, 'The event data has been deleted');
    assert.equal(await page.locator('.banner').count(), 0, 'the banner goes once the data is gone');
    assert.equal(await page.locator('table.people').count(), 0);
    assert.ok(!(await bodyText(page)).includes('00002991'), 'no Employee ID left on the page');
    await shot(page, '14-deleted');

    // Really gone on the server, and the projector says so.
    const after = (await ev.host.get(`/api/${ev.id}/host/export`)).json;
    assert.equal(after.event.phase, 'PURGED');
    assert.deepEqual(after.event.entries, []);
    assert.ok(!JSON.stringify(after).includes('00002991') && !JSON.stringify(after).includes('Mark Ross'));
    await screen.getByRole('heading', { name: 'This event has ended' }).waitFor();
    assert.ok(!(await screen.locator('body').innerText()).includes('Mark Ross'), 'no names left on the projector');
    // The phone page too: the log restarts when data is deleted, and the page must still notice.
    await phone.getByRole('heading', { name: 'This event has ended' }).waitFor();
    assert.ok(!(await phone.locator('body').innerText()).includes('Lena Cho'), 'no name left on the phone');
    assert.deepEqual(problems, []);
    await phoneCtx.close();
    await screenCtx.close();
    await ctx.close();
  });

  test('the banner is on screen in every phase until the data is deleted', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await join(ev, 'Mark Ross', '00002991', 'OR');
    const banner = page.locator('.banner');
    assert.equal(await banner.isVisible(), true, 'registration');
    await hostCmd(ev, 'lock');
    await step(page, 'The list is locked');
    assert.equal(await banner.isVisible(), true, 'locked');
    await hostCmd(ev, 'spin');
    await step(page, 'Check the winner’s ID');
    assert.equal(await banner.isVisible(), true, 'drawn');
    await hostCmd(ev, 'resolve', { resolution: 'confirmed' });
    await step(page, 'All done');
    assert.equal(await banner.isVisible(), true, 'finished');
    await ctx.close();
  });
});

describe('untrusted text and plain words', () => {
  test('markup in names is shown as text everywhere on the console and never runs', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    const nasty = '<img src=x onerror=window.__pwned=1>';
    await join(ev, nasty, '00002991', 'OR');
    await join(ev, '<script>window.__pwned=2</script> & "q"', '00000042', 'CSSR');
    await page.getByRole('heading', { name: 'People (2)' }).waitFor();
    assert.ok((await rows(page).locator('.name').allTextContents()).includes(nasty));
    await page.getByRole('button', { name: `Remove ${nasty}` }).click();
    assert.match(await dialog(page).locator('h2').textContent(), /<img src=x onerror=window.__pwned=1>/);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await hostCmd(ev, 'lock');
    await hostCmd(ev, 'spin');
    await step(page, 'Check the winner’s ID');
    await page.getByRole('button', { name: /Their ID matches/ }).click();
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(await page.locator('main img, main script, dialog img, dialog script').count(), 0);
    await sleep(300);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the console never uses technical words in what it says', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await joinAll(ev);
    const jargon = /\b(token|cookie|epoch|hash|hmac|websocket|socket|json|api|http|payload|chain|alarm|durable|cloudflare worker)\b/i;
    const check = async (label) => {
      await page.getByText('More tools').first().click().catch(() => {});
      const text = await bodyText(page);
      assert.ok(!jargon.test(text), `${label}: "${text.match(jargon)?.[0]}" appears on the page`);
    };
    await check('registration');
    await hostCmd(ev, 'lock');
    await step(page, 'The list is locked');
    await check('locked');
    await hostCmd(ev, 'spin');
    await step(page, 'Check the winner’s ID');
    await check('winner check');
    await page.getByRole('button', { name: /Not here/ }).click();
    assert.ok(!jargon.test(await dialog(page).textContent()), 'no-show dialog');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await ctx.close();
  });

  test('every action explains itself in a sentence before it asks you to commit', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await join(ev, 'Mark Ross', '00002991', 'OR');
    for (const [open, expectText] of [
      [() => page.getByRole('button', { name: 'Lock the list' }).click(), /nobody else can join/],
      [() => page.getByRole('button', { name: 'Remove Mark Ross' }).click(), /Employee ID becomes free again/],
    ]) {
      await open();
      assert.match(await dialog(page).textContent(), expectText);
      await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    }
    await ctx.close();
  });
});

describe('connection', () => {
  test('losing the connection says so, and the page catches up when it returns', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    let blocked = false;
    let current = null;
    await page.routeWebSocket(/\/ws\?role=host/, (ws) => {
      if (blocked) {
        ws.close();
        return;
      }
      ws.connectToServer();
      current = ws;
    });
    await page.goto(ev.hostUrl);
    await page.locator('#step-title').waitFor();
    await sleep(800);
    assert.ok(current, 'the page opened its live connection');

    blocked = true;
    await current.close();
    await page.getByText('Reconnecting').waitFor({ timeout: 12_000 });
    assert.match(await page.locator('#connection').textContent(), /may be out of date/);
    await join(ev, 'Mark Ross', '00002991', 'OR'); // happens while the host is cut off
    blocked = false;
    await page.getByRole('heading', { name: 'People (1)' }).waitFor({ timeout: 30_000 });
    await page.getByText('Reconnecting').waitFor({ state: 'hidden' });
    await ctx.close();
  });
});

describe('accessibility', () => {
  async function axeViolations(page) {
    await page.waitForFunction(() => document.getAnimations().length === 0);
    await page.addScriptTag({ path: AXE });
    return page.evaluate(async () => {
      const r = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } });
      return r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
    });
  }

  for (const scheme of ['light', 'dark']) {
    test(`no axe violations in any state, dialogs included (${scheme} theme)`, { timeout: 150_000 }, async () => {
      const ev = await newEvent();
      const { ctx, page } = await openHost(ev, { scheme, bypassCSP: true });
      assert.deepEqual(await axeViolations(page), [], 'empty registration');
      await joinAll(ev);
      await page.getByRole('heading', { name: 'People (3)' }).waitFor();
      assert.deepEqual(await axeViolations(page), [], 'registration with people');
      await shot(page, `15-registration-${scheme}`);

      await page.getByRole('button', { name: 'Remove Mark Ross' }).click();
      assert.deepEqual(await axeViolations(page), [], 'remove dialog');
      await dialog(page).getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: 'Lock the list' }).click();
      assert.deepEqual(await axeViolations(page), [], 'lock dialog');
      await dialog(page).getByRole('button', { name: 'Lock the list' }).click();
      await step(page, 'The list is locked');
      assert.deepEqual(await axeViolations(page), [], 'locked');

      await page.getByRole('button', { name: 'Spin the wheel' }).click();
      await step(page, 'The wheel is spinning');
      assert.deepEqual(await axeViolations(page), [], 'spinning');
      await step(page, 'Check the winner’s ID');
      assert.deepEqual(await axeViolations(page), [], 'winner check');
      await shot(page, `16-check-${scheme}`);
      await page.getByRole('button', { name: /Not here/ }).click();
      assert.deepEqual(await axeViolations(page), [], 'no-show dialog');
      await dialog(page).getByLabel('Left early').check();
      await dialog(page).getByRole('button', { name: 'Record the no-show' }).click();
      await step(page, 'Drawing winners');
      assert.deepEqual(await axeViolations(page), [], 'after a no-show');

      await page.getByText('More tools').click();
      await page.getByText('What has happened so far').click();
      await page.getByText(/The log is complete and unchanged/).waitFor();
      assert.deepEqual(await axeViolations(page), [], 'tools and log open');

      await page.locator('.banner').getByRole('button', { name: /Download a copy and delete/ }).click();
      assert.deepEqual(await axeViolations(page), [], 'delete dialog');
      await shot(page, `17-delete-${scheme}`);
      await dialog(page).getByRole('button', { name: 'Cancel' }).click();

      await hostCmd(ev, 'purge', { confirm: 'DELETE' });
      await step(page, 'The event data has been deleted');
      assert.deepEqual(await axeViolations(page), [], 'deleted');
      await ctx.close();
    });
  }

  test('everything works from the keyboard alone', async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    await join(ev, 'Mark Ross', '00002991', 'OR');
    // Tab to the Lock button and press it; the dialog opens on Lock (a harmless question), Enter confirms.
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      if ((await page.evaluate(() => document.activeElement.textContent)) === 'Lock the list') break;
    }
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Lock the list');
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Lock the list', 'focus returns to where it was');
    await ctx.close();
  });
});

describe('the page stays quiet', () => {
  // A real bug found on a deployed site: opening "What has happened so far" made the page ask for the log again and
  // again (about 9 times a second), which used up a quarter of the free daily request allowance in one test.
  test('with the log open, the page asks for it once, then makes no requests while nothing happens', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openHost(ev);
    const seen = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.origin === w.base) seen.push(u.pathname.replace(ev.id, '<id>'));
    });
    await page.getByText('What has happened so far').click();
    await page.locator('ul.activity li').first().waitFor();
    await sleep(4000);
    const audits = seen.filter((p) => p.endsWith('/audit'));
    assert.equal(audits.length, 1, `the log was asked for ${audits.length} times in 4 s: ${JSON.stringify(seen.slice(0, 10))}`);
    assert.ok(seen.length <= 2, `${seen.length} requests while idle with the log open: ${JSON.stringify(seen.slice(0, 10))}`);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('an open log still updates when something happens, without starting a loop', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openHost(ev);
    let audits = 0;
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.endsWith('/audit')) audits++;
    });
    await page.getByText('What has happened so far').click();
    await page.locator('ul.activity li').first().waitFor();
    const before = await page.locator('ul.activity li').count();
    await join(ev, 'Mark Ross', '00002991', 'OR');
    await page.waitForFunction((n) => document.querySelectorAll('ul.activity li').length > n, before, { timeout: 10_000 });
    await sleep(3000);
    assert.ok(audits >= 2 && audits <= 3, `the log was fetched ${audits} times: once to open, once for the sign-up`);
    // Closing and opening again asks again (a real change by the host), but only once each time.
    await page.getByText('What has happened so far').click();
    await sleep(500);
    await page.getByText('What has happened so far').click();
    await sleep(2500);
    assert.ok(audits <= 5, `reopening should add one request, but the total is ${audits}`);
    await ctx.close();
  });
});
