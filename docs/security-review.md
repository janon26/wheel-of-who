# Security review (milestone 7)

This is a walk through what could go wrong, what stops it, which test proves it, and what is left over. It covers the code as of the end of milestone 7. It is a review by the people who wrote the code, backed by tests that attack it, not an independent audit. Nothing here has been run against a real deployment yet; section 6 lists what only a deployed rehearsal can confirm.

## 1. What is being protected

| Asset | Who may see it | Where it lives |
|---|---|---|
| Employee IDs (8 digits, with leading zeros) | The host console and the host export only | SQLite in one Durable Object per event |
| Names and divisions | The room (names, divisions) and the host | Same |
| The draw (fairness) | Everyone, through the public log | Server only: pick first, animation after |
| Host link and projector link | Whoever the host gives them to | Nowhere: derived with HMAC from `MASTER_SECRET` |
| `MASTER_SECRET`, `CREATE_KEY` | The deployer | Cloudflare secrets, and a git-ignored `.dev.vars` locally |

## 2. Attackers considered

1. **Someone in the room** with a phone: registers twice, types a coworker's ID, tries to read other people's IDs, sends hostile text as a name.
2. **Someone outside the room** who has seen or been sent a photo of the QR code.
3. **Anyone on the internet** who finds the address: probes routes, fuzzes input, tries to guess links or the create key, opens WebSockets from another site.
4. **A dishonest or careless host**: wants a favourite to win, or leaves data behind.
5. **A mistake**: a bug that logs an ID, an error page that leaks internals, a CSV that runs a formula, a weak secret.

## 3. Findings, by what happened

### Found and fixed during milestone 7

| # | Finding | How it was found | Fix | Test |
|---|---|---|---|---|
| 1 | The spreadsheet export would let a name like `=HYPERLINK(...)` run as a formula when the host opened it, and would turn `00002991` into the number 2991. | Review of the planned export | Every text cell starting with `= + - @`, tab, carriage return (or their full-width look-alikes, also after leading spaces) gets an apostrophe. IDs are written as `="00002991"` after being checked to be exactly 8 digits. UTF-8 with a byte order mark, CRLF, every cell quoted. | `test/export.test.js` (15, including a 5,000-string fuzz and a small CSV reader that proves the output parses back), `integration/api.it.js` (raw bytes, host only) |
| 2 | Error messages from the database could contain an Employee ID or a name and end up in the Cloudflare logs. | Review of the catch blocks | `safeErrorText` masks any run of 8 or more digits, removes control characters, caps the length, and cannot itself throw. Every catch uses it. The Worker also wraps the whole router so any bug returns a plain `500 {"error":"internal"}`. | `test/http.test.js`; the fuzz tests below never see a 5xx |
| 3 | Guessing the create key at `/new` had no throttle. | Review | `NewGateDO` counts only failed attempts: 10 per address and 50 in total per 10 minutes, then `429` with `Retry-After`. A correct key never counts. | `integration/hardening.it.js` (own worker) |
| 4 | A short or empty secret would have been accepted and produced guessable links. | Review | `/new` refuses with `not_configured` unless `MASTER_SECRET` is at least 32 characters and `CREATE_KEY` at least 24. | `test/auth.test.js`, `integration/hardening.it.js` |
| 5 | Missing browser protections: no clickjacking block, no referrer policy, no transport-security header, no feature policy. | Review | `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Strict-Transport-Security`, `Permissions-Policy` (camera, microphone, geolocation, payment, usb, bluetooth and serial off; the wake lock and full screen the projector uses are left alone), COOP and CORP `same-origin`, on every response the Worker makes and, through `public/_headers`, on every static file. A test fails if the two lists drift apart. | `test/http.test.js`, `integration/hardening.it.js` |
| 6 | A `Permissions-Policy` entry (`interest-cohort`) that browsers no longer know produced console warnings. | The browser tests treat any console warning as a failure | Removed. | Every browser suite |
| 7 | Three pages each carried their own copy of the reconnecting WebSocket code, so a fix in one would not reach the others. | Review | All three now use `public/live.js`. | The join, projector and host browser suites (the safety net from earlier milestones) |

### Found on the first real deployment

| # | Finding | Fix | Test |
|---|---|---|---|
| 11 | Opening the host's "What has happened so far" panel made the page request the log in a loop (about 9 a second), which would have used up the free daily request allowance (100,000) in about three hours with the panel left open, after which the site fails until the next day. Not a data leak, but an availability risk. Found by the real rehearsal, not by earlier tests. | The panel fetches only when the host opens it. | `integration/host.it.js` ("the page stays quiet"); `scripts/probe-live.js` against a deployed site |

### Found by the new attack tests (and fixed or explained)

| # | What the test found | Outcome |
|---|---|---|
| 8 | Fuzzing `/new` on the same worker as the other fuzzing tripped the create-key throttle. | Not a bug: the throttle worked. `/new` is now fuzzed on its own worker, and a separate test proves the throttle. |
| 9 | `safeErrorText(Object.create(null))` threw. | Fixed: the string conversion is wrapped, and the result is `Error: (unprintable)`. |
| 10 | The model-based test discovered that `saveState` never deletes rows, so after a purge it would leave names behind **if** it were used on its own. | Not a bug in the product: a purge calls `storage.deleteAll()` and rebuilds the database, and this is documented on `saveState`. The at-rest test proves a sentinel name, ID and reason are absent from the database files after a purge. The model test now follows the same path as the Durable Object. |

### Checked and found to hold (no change needed)

- No 5xx and no leaked internals across the fuzz runs below, and afterwards the audit chain still verifies and every stored ID is still exactly 8 digits.
- Employee IDs never appear in the public view, a phone view, the projector socket, or the audit events, in 1,500 random sequences (`test/model.test.js`).
- Nobody can be added after lock, nobody wins twice, and a second spin while a draw is open is refused, in the same 1,500 sequences.
- Hostile strings that get past validation (quotes, `DROP TABLE`, bidi controls, 5,000 characters) are stored and read back exactly and the tables survive (`test/store.test.js`): every statement uses bound parameters; the only text built into SQL is a run of `?` marks.
- `npm audit` finds nothing, and there are **no runtime dependencies** at all (`package.json` has no `dependencies`). The deployed pages load nothing from outside the site.
- A scan of everything git would track found no secrets. `.dev.vars` is ignored and was never committed. Exports and offline draw logs (which hold names and IDs) are now ignored too.

## 4. Threat walk-through with evidence

| Threat | What stops it | Evidence |
|---|---|---|
| Registering twice | One live entry per Employee ID and per device cookie; a removed entry frees its ID | Core unit tests; model test invariant "two live entries never share an ID or a device" |
| Typing someone else's ID | The host sees IDs, removes the squatter before lock and can block the phone; the person's physical ID is checked again at the draw | `integration/host.it.js` squatter flow |
| Joining from outside | Rotating QR (2 minutes; current and previous accepted), 5-minute ticket cookie, secret projector link | `integration/rotation.it.js`, `integration/join.it.js` |
| Adding after lock, or unlocking after a draw | The state machine refuses both | Core tests, model test, host fuzz |
| Re-rolling | The server refuses a spin while a draw is open; every settlement is logged; the offline script enforces the same | Core tests, model test, `test/fallback-draw.test.js` |
| Rigging by the animation | The server picks first; the animation is derived from the pick | `test/rng.test.js` (uniformity, rejection sampling), `test/wheel.test.js`, screen browser tests read the pixel under the pointer |
| Script injection through names | `textContent` only, a text-only DOM builder that refuses `style`, strict CSP (`default-src 'none'`, `script-src 'self'`, no inline anything), controls and bidi stripped | Phone, projector and host browser suites with hostile names; phone, host and anonymous fuzz |
| Formula injection through the spreadsheet | See finding 1 | `test/export.test.js` |
| Embedding the pages in another site | `X-Frame-Options: DENY`, `frame-ancestors 'none'` | Header tests |
| A web page on another site talking to the sockets | Origin check on WebSocket upgrades and on every POST | `integration/hardening.it.js` |
| Guessing the host or projector link | Links are HMACs of the event id, role and epoch under `MASTER_SECRET`, compared in constant time; 32+ character secret enforced | `test/auth.test.js`; anonymous fuzz |
| Guessing the create key | 24+ character key, throttled (finding 3) | `integration/hardening.it.js` |
| Flooding | Body limit 2 KB (4 KB at `/new`), 300 entries, 400 sockets, 256-byte socket messages, per-device 10 registrations a minute, per-address limits, 60 messages a minute per socket | Fuzz tests and `integration/api.it.js` |
| A leaked host link | One click replaces both links and ends the old sessions at once | `integration/host.it.js` |
| Data left behind | Banner in every phase; typed confirmation; `deleteAll()` and a fresh database; every phone, projector and host page told | `integration/host.it.js`, at-rest test in `integration/hardening.it.js` |
| A log or error that leaks an ID | `safeErrorText`; the audit log refuses any payload with an Employee ID key | `test/chain.test.js`, `test/http.test.js` |

### The fuzz runs, in numbers

All against the real Worker and Durable Object under `wrangler dev`, in `integration/hardening.it.js`:

- about 5,900 anonymous requests (bad methods, paths, headers, odd encodings, oversized and malformed bodies) with no 5xx;
- 200 hostile requests at `/new`;
- 100 hostile phone submissions;
- 350 hostile host commands, after which the phase is still sensible and the audit chain still verifies;
- hostile WebSocket frames (binary, huge, malformed JSON, wrong types).

And in `test/model.test.js`: 1,500 random sequences of up to 70 actions (about 9,000 registrations, 1,800 draws, 850 confirmed winners, 320 no-shows, 330 deletions), with the full invariant list checked every few steps and the database compared with memory.

## 5. Accepted risks

1. **A photo of the QR code relayed to someone outside the room works for up to 4 minutes** (2-minute rotation, current and previous code accepted). This was a deliberate trade for people who are not comfortable with technology. The backstop is that the host compares the winner's physical ID with the Employee ID on the screen before confirming. Unchanged from the plan.
2. **A dishonest host could invent a no-show.** The reason is shown on the projector and kept in the hash-chained public log; the chain can be checked by anyone with the export. It cannot be prevented, only made visible.
3. **The create-key throttle can be used to lock the deployer out of `/new`** for 10 minutes by failing 50 times (from any addresses). Existing events are not affected. Accepted: creating an event is rare and can be done the day before; the alternative (no throttle) is worse.
4. **One person with two valid Employee IDs** can register twice from two phones. The physical ID check catches it at the draw.
5. **A purged event leaves a bare tombstone** (event id, name, a count of draws, and one "purged" log line with counts). No person's data is in it.
6. **Cloudflare's own storage behaviour.** `deleteAll()` removes the data from the Durable Object's storage; how soon the underlying disk space is reused is Cloudflare's matter. The local test confirms the database files hold no trace after a purge; it cannot confirm anything about Cloudflare's disks.
7. **Employee IDs are shown on the host's screen and the offline script's terminal.** That is the purpose: the host must compare them with the physical card. They are never shown on the projector or written to the public log.

## 6. Not verifiable until it is deployed

These need a real deployment and the milestone 8 rehearsal:

- Real HTTPS behaviour of cookies (`Secure`, `HttpOnly`, `SameSite`) and of the `Strict-Transport-Security` header.
- How the production runtime closes WebSockets (the local runtime differs in small ways, which is why host and projector sockets are checked against the link's epoch rather than relying on a close frame).
- Whether `CF-Connecting-IP` behaves as expected for ~50 phones behind one venue network. The per-address registration limit is deliberately loose (300 a minute) for this reason, and the per-device limit is the strict one.
- Whether anything else makes the pages chatty on real devices. `scripts/probe-live.js` measured 0 requests while idle on the real site, but only a rehearsal with real phones shows sleeping, waking and flaky networks.
- The current Cloudflare free-tier limits, in particular the daily cap on SQLite rows written. Re-read Cloudflare's limits page before the event.
- Scanning the QR code off a real projector with real phone cameras.

## 7. How to repeat this review

```
npm test                    # unit tests, including the model-based and export tests
npm run test:integration    # the real Worker and Durable Object, fuzzing, real browsers
npm audit                   # known problems in development tools (there are no runtime dependencies)
```

A useful habit when changing a rule: break it on purpose (for example remove the "no spin while a draw is open" check) and confirm a test fails. Every milestone's tests were checked this way, and the model test and the offline script test were too.
