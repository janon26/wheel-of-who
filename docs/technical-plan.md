# Wheel Of Who? Technical Plan

Status: milestones 1 (core rules), 2 (Durable Object adapter and Worker), 3 (QR encoder), 4 (join page), 5 (wheel and projector screen), 6 (host console) and 7 (hardening, export and deletion) are built and tested. Milestone 8 (rehearsal on a real deployment) is still to do. Decisions come from `docs/design-decisions.md`; the security walk-through is in `docs/security-review.md`.

Note: this plan was drafted in a sandbox without network access. Where it mentions limits of that sandbox, they do not apply when building on a normal machine (see sections 2, 10, 16 and 18).

## 1. What we're building

A wheel-of-names clone for ~50 people in one room.
- The projector shows the wheel and a QR code that changes every 2 minutes.
- Phones scan it and register (Name, Employee ID, Division).
- A volunteer pharmacist (the host) locks the list, spins, checks the winner's physical ID, and either confirms or marks a no-show.
- Past winners drop off the wheel.
- Everything is logged.
- Everything runs on free tiers.

## 2. Architecture

```
 Phone (join page) ─┐
 Projector (screen) ─┼─ HTTPS / WebSocket ─► Cloudflare Worker ─► Durable Object "Event" (1 per event)
 Host console ──────┘                         (router, auth)        SQLite storage + alarms
```

- **Worker** (`worker.js`): routing, `/new` (gated by `CREATE_KEY`), serves static files (Workers Static Assets), forwards each request to the right Event Durable Object. It holds no state. The secret-link checks run inside the Durable Object, because the link epoch lives there (see section 20).
- **Durable Object, one per event** (`event-do.js`): the single source of truth. A single-threaded object means there are no race conditions on "is this ID taken?", "is the list locked?", or "who is the winner?". It uses the **WebSocket Hibernation API** (`ctx.acceptWebSocket`), so idle sockets cost no duration.
- **Storage:** the DO's built-in SQLite. Free plan supports only SQLite-backed DOs, which is what we want.
- **Pure core** (`core/*.js`): all rules (state machine, RNG, labels, hash chain, validation) are plain JS with no Cloudflare imports. The DO is a thin adapter. This lets the rules be unit-tested in plain Node. The core is fully synchronous, including SHA-256 (a small pure-JS implementation checked against NIST vectors and `node:crypto`), so the adapter can read state, apply a transition and write the result with no `await` in between and no other request can interleave. Transitions never mutate their input: each returns `{ ok, state, events }` or `{ ok: false, error }`, and the adapter persists the new state and appends the events to the hash chain in one step.
- **Frontend:** vanilla HTML/JS/canvas. No framework, no build step, no runtime npm dependencies. The QR encoder is written in-house so the deployed pages stay dependency-free. Test tooling (wrangler, a QR decoder, Playwright) may be dev dependencies only.

## 3. Links and secrets

| Link | Who | Notes |
|---|---|---|
| `/new` | Whoever deploys | Gated by `CREATE_KEY` (a Worker secret). Creates the event and shows the two links below. |
| `/h/<eventId>/<hostToken>` | Host (volunteer) | The secret link. Controls lock, spin, resolve, delete. |
| `/s/<eventId>/<screenToken>` | Projector | Also secret. If it were public, anyone could read the live QR from home and defeat the presence check. |
| `/j/<eventId>?t=<qrToken>` | Everyone, via QR | Valid only while the token is fresh. |

- `hostToken = HMAC-SHA256(MASTER_SECRET, eventId + ":host:" + epoch)`, base64url. The same construction is used for `screenToken`. Nothing is stored, and tokens are compared in constant time.
- The host link is exchanged on first load for an HttpOnly, SameSite=Strict cookie, and the server answers with a 302 to the token-free URL (`/h/<id>`), so the token is gone from the address bar, screenshots and history. The page shells at `/h/<id>`, `/s/<id>` and `/j/<id>` carry no secrets and need no cookie; data and actions are behind the cookie on `/api`. (A Strict cookie is not sent on the redirect that follows a cross-site navigation, which is why the shell does not require it.)
- "Rotate host link" in the console bumps `epoch`, which invalidates the old link. This covers the case where the volunteer forwards it by mistake.
- Secrets to set once: `MASTER_SECRET`, `CREATE_KEY`.

## 4. Event state machine

```
REGISTRATION ──lock──► LOCKED ──spin──► DRAWN ──confirm──► LOCKED (winner removed from the pool)
     ▲                    │                │
     └──unlock (only if   │                └──no-show(reason)──► LOCKED (entrant removed, spin enabled again)
        no draw yet)      └──── pool empty ────► FINISHED
```

Rules:
- Spin is allowed only in `LOCKED`, with at least 1 entrant in the pool.
- While `DRAWN`, spin is disabled until the host resolves it. **The host cannot re-roll until a preferred name comes up.** Every spin ends in a confirmed winner or a logged no-show with a reason, and it is visible on screen.
- Unlock is allowed only before the first draw, and the log records it on screen. After the first draw nobody can be added.
- Host removal of an entrant is allowed before lock (squatter case) and after lock only as a no-show resolution.

## 5. Data model (SQLite inside the DO)

```sql
event(id, name, state, epoch, divisions_json, locked_at, list_hash, draw_count)
entry(id TEXT PK /*random uuid*/, name, display_label, division, emp_id TEXT UNIQUE /*8-digit string*/,
      device_id, created_at, slot INT /*shuffled order, set at lock*/,
      status TEXT /*active|removed|winner*/, removed_reason)
device_ban(device_id PK)
draw(n PK, entry_id, pool_size, pool_hash, params_json, drawn_at, resolution /*confirmed|no_show*/, reason, resolved_at)
audit(seq PK, ts, type, payload_json, prev_hash, hash)   -- append-only, hash-chained
token(token PK, issued_at, expires_at)                    -- current + previous QR token only
```

- `emp_id` is stored as **text**, exactly 8 digits, and is never converted to a number. This keeps leading zeros (`00002991` stays `00002991`). Uniqueness is enforced with a **partial unique index** (`CREATE UNIQUE INDEX ... ON entry(emp_id) WHERE status != 'removed'`), not a plain `UNIQUE`: a removed squatter must free the ID for its real owner. The core applies the same rule (removed entries do not count).
- `divisions_json` is seeded at event creation with the 7 Pharmacy divisions (see section 6) and is editable by the host until lock.
- The ID format is fixed in code (`^[0-9]{8}$`). There is no `id_pattern` column and no per-event setting.

## 6. Rotating QR and the sign-up flow

1. An alarm runs every **2 minutes** while the event is in `REGISTRATION`. It mints a random 128-bit token and keeps the current and previous ones. A scan is therefore valid for **2-4 minutes**, which covers slow cameras, slow readers and "scan just before refresh". (It was 30 s / 30-60 s until 2026-12-16, when it was lengthened so that people who are not comfortable with technology are never rushed.) The interval lives in one place, `QR_ROTATE_MS` in `src/core/state.js`; the server sends it with every code (`qr.rotateMs`) and the projector displays it. An optional `QR_ROTATE_MS` Worker variable overrides it for tests only (whole milliseconds from 5 s to 10 min, anything else ignored); production never sets it.
2. The screen receives each new token over WebSocket and redraws the QR. The URL is `/j/<eventId>?t=<token>`.
3. A phone opening that URL does `GET /j/...?t=`. The server checks the token and sets a **short-lived signed ticket cookie** (5 min, bound to the device id), then redirects to `/j/<eventId>` without the token. Scan-time freshness is what matters, so a slow typist doesn't get "token expired" mid-form.
4. The form submits `POST /api/register` with the ticket. On success the phone shows "You're in as <label>". Re-scanning the same device shows its existing entry.
5. A device can edit its own entry until lock (typo fixes). Edits are logged. One device means one entry.

Divisions (dropdown, in this order, default for every new event):
1. CSSR
2. Inpatient
3. Outpatient
4. OR
5. MedExpress
6. Clinical Pharmacy
7. Warehouse

Validation:
- Name: NFC-normalize, strip control and bidi characters, collapse spaces, 1-60 characters (counted in code points). A name containing a run of 8 or more digits is rejected (`name_looks_like_id`): it is almost certainly an Employee ID typed into the wrong box, and names are public.
- Employee ID: surrounding whitespace is trimmed, then it must match `^[0-9]{8}$` exactly. Leading zeros are kept as typed. The phone field is `type="text" inputmode="numeric" maxlength="8"`. A `type="number"` field would silently drop the leading zeros, so it is not used. Pasted full-width digits and spaces inside the number are rejected, not "fixed".
- Division must be exactly one of the event's dropdown values. The server rejects anything else, so the list can't be bypassed from the phone.
- Request body ≤ 2 KB.
- Rate limits are in the DO: loose per-IP (everyone shares the room's NAT), strict per device and per ticket, plus a hard cap of 300 entries.
- If the ID is already taken: "That ID is already registered. Please see the host." The host resolves it at the door.
- If the host removes a squatter, that **device is banned** from re-registering. The ID is freed for the real owner. The ban is the default and can be switched off per removal (`ban: false`), for example for an accidental duplicate.

Honest limits:
- Someone in the room can relay a photo of the QR to a person elsewhere within the 4-minute window (2 minutes as the current code plus 2 as the previous one; it was 60 s before the interval was lengthened). The physical ID check on the winner is the backstop for this. If that window ever feels too generous, the interval can be shortened to 1 minute (valid 1-2 minutes) by changing one constant.
- 8-digit IDs are short and many are low numbers, so they are easy to guess. The ID is a uniqueness key and not proof of who someone is. The physical ID check is what actually proves identity.

## 7. Fair draw

Server-side, in the DO, on host command:

```
pool = entries where status='active'            // locked list minus winners and removed
n = pool.length
pick index i via rejection sampling:
    buf = Uint32Array(1)
    limit = floor(2^32 / n) * n
    do { crypto.getRandomValues(buf) } while (buf[0] >= limit)
    i = buf[0] % n
```

- Rejection sampling removes modulo bias, so every entrant gets exactly 1/n.
- The pick is stored in `draw` before any animation exists. The animation cannot influence it.
- For the animation the server also generates, from the same RNG, `u ∈ [0.1, 0.9]` (where in the slice the pointer lands) and `spins ∈ [5, 8]`.
- Fairness across re-draws: a no-show removes one entrant and the next draw is uniform over the rest, so everyone left stays on equal odds. Registering a fake or duplicate ID can't raise anyone's odds, because a fake that comes up fails the ID check and is removed.

## 8. Wheel rendering ("wheel of names" style, readable at 50)

- HTML canvas, devicePixelRatio-aware, full-height on the projector.
- n **equal** slices of 360°/n. No empty slices and no gaps, whatever n is. Slice order is **shuffled once at lock** with the same crypto RNG and then frozen.
- Slice color by Division (7 divisions, 7 colors), with a legend. Colors come from a colorblind-safe palette.
- Labels run radially. Font size is `min(28px, arc length at label radius × 0.8)` and text is truncated with an ellipsis by `measureText`. At 50 slices that's ≈7.2° per slice, which gives ~25px text on a 1080p screen. Above ~100 entries the wheel labels only the slices near the pointer.
- Labels: `First L.`, extended letter by letter until unique, then `(2)` for identical full names. They update live before lock and are **frozen at lock**. Slices show the label because space is tight.
- The winner card shows the **full name + Division** (large), and the entrant and winner lists show full names next to labels. The employee ID never appears on the screen.
- Spin: ease-out quart over 8s. The final rotation is `-(slot + u) * 2π/n + spins * 2π`. The pointer is at the top.
- Sync: the server sends `draw_start { n, winnerSlot, u, spins, durationMs, startAt }` to **screen and host only**. Clocks are aligned by a ping/pong offset. A screen that reconnects mid-spin resumes at the right phase from the state snapshot.
- Phones get nothing about the winner until a server alarm broadcasts `reveal` at the end of the animation.
- Winner removal: after confirm, the wheel re-renders with n-1 slices (short transition). Slice order and colors don't reshuffle.

## 9. Audit log

- Append-only, hash-chained: `hash = SHA-256(prev_hash || canonical_json(event))`.
- Events: `event_created`, `registered`, `edited`, `removed(reason)`, `device_banned`, `locked(list_hash)`, `unlocked`, `draw(n, pool_size, winner_entry)`, `resolved(confirmed | no_show(reason))`, `divisions_changed`, `host_link_rotated`, `purged`.
- Payloads carry `entry_id`, `name`, `label` and `division`, never an Employee ID. The chain refuses any payload with an ID-like key (`empId`, `emp_id`, `employeeId`, at any depth). Each record's hash covers `{seq, ts, type, payload}`.
- On screen: a toggleable panel (key `L`) shows the log, and the footer always shows the short chain head and the locked-list hash.
- `list_hash` = SHA-256 over the ordered `(entry_id, name, label, division)` of the locked list, i.e. exactly what the room sees. **IDs are excluded**, because 8-digit IDs could be brute-forced from a hash.
- Host export (JSON/CSV) includes IDs. The public view never does. In the CSV, write the ID so spreadsheet apps keep the leading zeros (for example `="00002991"`, or import-as-text instructions); otherwise Excel turns `00002991` into `2991`. The JSON export keeps it as a string.
- Honest limit: the host's server can't be cryptographically distrusted, since the log is on the same system. This gives *visibility and tamper-evidence for what the room saw*, not mathematical proof. Commit-reveal seeding (rejected earlier) is the upgrade path if that is ever needed.

## 10. QR encoder (in-house)

- Byte mode, error correction level M, versions 1-10 (a ~70-char URL fits in version 4-5), all 8 masks scored by the standard penalty rules. Output is an SVG or canvas bitmap with a 4-module quiet zone.
- Verified in testing by decoding the output with an independent decoder (a dev-only dependency such as `jsQR`, or OpenCV's QRCodeDetector if available) over many sample URLs and every version/mask, plus a real phone camera check on the projector.

As built (milestone 3), in `public/qr.js`, a dependency-free ES module used by the projector page and by the tests:

- `encode(text, { version?, mask? })` returns `{ version, size, mask, modules, get(x, y) }`. By default it picks the smallest version that fits the UTF-8 bytes and the lowest-penalty mask (ties go to the lowest mask number). It throws a `RangeError` above 213 bytes. A realistic joining URL (`https://<host>/j/<12 chars>?t=<22 chars>`, about 80 bytes) is version 5, a 37x37 symbol.
- Rendering helpers: `toSvgElement(document, qr)` builds the `<svg>` with DOM calls only (no `innerHTML`, presentation attributes instead of inline styles, so the strict CSP is satisfied); `toSvgPath` returns the path data; `drawCanvas(ctx, qr, { size })` uses a whole number of pixels per module so edges stay sharp and returns the canvas size to use. All three include the 4-module quiet zone.
- Penalty scoring follows ISO 18004: N1 runs, N2 2x2 blocks, N3 finder-like patterns (the quiet zone counts as light), N4 dark proportion in 5% steps.
- Verified three ways, none of which depend on the encoder being right about itself: (1) decoded with `jsQR` for every version x every mask (80 symbols, filled to capacity and lightly filled), 300 realistic URLs, 300 random texts including non-ASCII, at 3 px per module with a 2-module quiet zone, and with damaged modules; (2) compared module for module with the `qrcode` package as a reference encoder for every version x mask x three payload sizes (240 symbols), which also proves the Reed-Solomon blocks and interleaving for every block structure; (3) known values: the codeword and capacity tables, the published Reed-Solomon worked example, all 8 format strings and the 4 version codes. Both libraries are dev-only.
- Not verifiable here: scanning from a real projector with real phone cameras. `npm run qr` prints a code in the terminal for a quick check with a phone, and the rehearsal (milestone 8) does the real one. Make the projected code large (at least 8-10 px per module on a 1080p screen, i.e. about 400 px or more for version 5) with the white quiet zone intact, on a plain light background.

## 11. Free-tier budget (from Cloudflare's current docs, Dec 2026)

| Resource | Free limit | Our usage (50 people, 2h) |
|---|---|---|
| Worker and DO requests | 100,000/day | measured: about 7-12 per page load, then none while idle (sockets are not requests); a whole 3-phone event is about 60. For 50 phones plan on well under 1,000 |
| DO duration | 13,000 GB-s/day | ~900 GB-s at worst (hibernation makes it far less) |
| SQL storage | 5 GB total | a few KB |
| SQL rows written | check the current limit (it is a daily cap on the free plan) | ~500-1,500: only changed rows are written (a registration is about 2-3 rows, a QR rotation 2) |

- Alarms: one every 2 minutes, only during `REGISTRATION`, so about 60 for a 2-hour event (the 30 s interval used ~240).
- Incoming WebSocket messages are billed at a 20:1 ratio. Outgoing messages are free.
- Going over a free limit makes operations fail with an error rather than bill you. We're far from every limit.
- Verify these numbers again before the event, since Cloudflare changes them.
- **Measure, don't assume.** `node scripts/probe-live.js https://<address>` opens a projector, a host (log panel open) and three phones against the deployed site and prints requests per page while idle (it needs the create key, typed at a hidden prompt, and deletes its own test event). Expect 0 requests and 1 socket per page. The dashboard's Workers & Pages overview shows "Requests today"; check it after a rehearsal. See the finding at the end of section 24.

## 12. Threat table

| Threat | Mitigation | Residual risk |
|---|---|---|
| Register twice | UNIQUE emp_id, one entry per device | A person with two valid IDs. Physical ID check catches it. |
| Squat a coworker's ID (easy, since IDs are 8 digits and guessable) | Host resolves at the door, removes the squatter, bans the device | Needs the host to be at the door |
| Join from outside the room | Rotating QR, secret screen link | A photo relayed within 4 minutes. Winner's physical ID check. |
| Join after lock / mid-draw | State machine rejects, no unlock after first draw | None |
| Host re-rolls until a favorite wins | Spin disabled until the draw is resolved. No-shows need a reason and are shown on screen. | A host could lie about a no-show. It is on the public log. |
| Result tampering via the animation | Server picks first, animation is derived | None |
| XSS via names | Names inserted with `textContent` only, strict CSP, control/bidi stripped | None |
| Flooding | Caps and rate limits in the DO | A bigger flood could hit the free daily limit, so the host would fall back to the runbook |
| Host link leaks | Cookie exchange, URL stripped, one-click rotate | Anyone who gets the link before rotation |
| Guessing the create key at `/new` | 24+ character key, failed attempts throttled (10 per address and 50 in total per 10 minutes) | Someone can lock the deployer out of `/new` for 10 minutes; existing events are unaffected |
| Weak secrets | `/new` refuses unless `MASTER_SECRET` is 32+ and `CREATE_KEY` 24+ characters | None |
| A spreadsheet formula hidden in a name | Export prefixes risky cells; IDs written as text | The apostrophe is visible on names that really start with `=`, `+`, `-` or `@` |
| An ID or name in a server log | `safeErrorText` masks 8+ digit runs and strips controls; the audit log refuses ID fields | None known |
| Framing, sniffing, referrer leaks, another site's WebSocket | Security headers on every response and static file, Origin checks | None |
| The deployment is down at the event | Offline fallback script (section 14) | Needs an export taken before the outage |

The full walk-through with test evidence, findings and accepted risks is in `docs/security-review.md`.

## 13. Data deletion (manual, as chosen; as built)

- Host console has **Download a copy and delete** (three steps: download, tick "I downloaded and saved it", type `DELETE`). The server runs `storage.deleteAll()`, clears the alarm, rebuilds an empty database and leaves a bare tombstone: the event id and name, a count of draws, and one `purged` log line holding counts only. Every open page is told first and closes.
- A persistent banner in the console says "Names and Employee IDs are still stored" in every phase until it is done.
- The download is the JSON export (everything, with the log and its verification) and, for spreadsheets, two CSV files (people; draws and no-shows). See section 24.
- Tested at rest: after a purge a sentinel name, Employee ID and no-show reason are absent from the persisted database files (with a control showing the search finds them before the purge).
- Alternative: delete the Durable Object namespace in the Cloudflare dashboard.
- Reminder: because deletion is manual, forgetting it leaves IDs stored indefinitely.

## 14. Failure runbook

- Screen or phone drops: auto-reconnect with backoff, then a full state snapshot (with a version number) resyncs it.
- DO restart: all state is in SQLite, so nothing is lost.
- Host link lost or leaked: use **Replace the links** in the console (needs the old link, so keep the host page open), or create a new event.
- Create key lockout (`429` at `/new`): wait 10 minutes. Create the event before the day.
- Venue network down, or the service is unavailable: **before locking, download the JSON copy** from the host console. If the network or the service fails later, run the offline draw on the host's own computer:

  ```
  node scripts/fallback-draw.js wheel-of-who-<event>.json
  ```

  It needs only Node 20 or newer and this repository (no `npm install`, no network). It draws with the same random code as the website (the pick is made first, with rejection sampling), takes the people still on the wheel in wheel order, shows the winner with the Employee ID to compare against the physical ID, and then insists on `y` (winner confirmed) or `n` plus a reason (no-show) before the next spin. Everything goes to `<export>.fallback-log.jsonl` as a hash chain; quitting and restarting replays that log, so a draw that was open is still open (no re-roll), and an altered log is refused. An export taken with a draw already open continues from that draw. The log and the export hold names and IDs: keep them private and delete them afterwards (they are git-ignored).

## 15. Repo layout

```
wheel-of-who/
  wrangler.toml            # DO binding, SQLite migration, static assets
  src/worker.js            # router, token checks
  src/event-do.js          # DO adapter: WS hibernation, SQLite, alarms
  src/core/                # state.js rng.js labels.js chain.js validate.js (pure, tested)
  public/                  # screen.html join.html host.html wheel.js qr.js ui.css
  scripts/                 # qr-preview.js (try a QR), fallback-draw.js (offline draw)
  test/                    # node:test suites
  integration/             # real Worker + Durable Object + browser tests (*.it.js)
```

The list above is the original sketch. Later milestones added more files in each folder (for example `src/store.js`, `src/auth.js`, `src/http.js`, `src/ratelimit.js`, `src/new-gate.js`, `src/core/export.js`, and the `*-logic.js`, `live.js` and `dom.js` helpers in `public/`); `AGENTS.md` has the current list.

## 16. Testing plan

1. **Unit (node:test):** RNG (rejection sampling bound, chi-square uniformity over 1M draws for n=7 and n=50), state-machine transitions (every illegal move rejected), label disambiguation, hash-chain verify and tamper detection, validation (accepts `00002991`; rejects 7 or 9 digits, letters, spaces inside, and a division not in the list; leading zeros are preserved end to end), token window (2-4 minutes by default; the real-time tests run the same logic with a short override interval).
2. **QR:** encode ~200 URLs, decode with an independent decoder, all versions and masks.
3. **Wheel (headless Chrome via Playwright):** for n = 2, 7, 50, 100, render the final frame and check the slice under the pointer is the server's winner. Check there are no empty slices and that labels don't overflow.
4. **Integration:** run the DO adapter under `wrangler dev` (or Miniflare / `@cloudflare/vitest-pool-workers`) with several simulated phones, a screen and a host: register, lock, draw, no-show, re-draw, confirm, purge.
5. **Rehearsal:** a dry run with ~10 real phones before the actual event.

## 17. Build order

1. Core rules and tests (done). 2. DO adapter and Worker (done). 3. QR encoder (done). 4. Join page (done). 5. Wheel and screen (done). 6. Host console (done). 7. Hardening, export and purge (done). 8. Rehearsal.

## 18. Deployment

- Free Cloudflare account, then `npx wrangler login`, `npx wrangler secret put MASTER_SECRET`, `npx wrangler secret put CREATE_KEY`, `npx wrangler deploy`.
- These are run by the user, not by the coding assistant. Secrets are typed by the user and never pasted into chat or committed. Local development uses a git-ignored `.dev.vars`.

## 19. Open items

1. One deployment serving many events (the plan's default, assumed but not yet confirmed) or a fresh deploy per event.

Resolved: the division list (7 divisions, section 6) and the Employee ID format (8 digits, section 6).

## 20. Routes, cookies and protocol (as built in milestone 2)

### Routes

| Route | Who | What |
|---|---|---|
| `GET /new`, `POST /new` | deployer | Form, or create with `Authorization: Bearer <CREATE_KEY>` / JSON `{key}` / form field `key`. Returns the two secret links (HTML, or JSON with `Accept: application/json`). |
| `GET /h/<id>/<token>`, `GET /s/<id>/<token>` | host, projector | Checked by the DO against the current epoch. Sets the cookie, 302 to `/h/<id>` or `/s/<id>`. Wrong token: plain 404. |
| `GET /h/<id>`, `/s/<id>`, `/j/<id>` | anyone | Static page shells. No secrets inside. |
| `GET /j/<id>?t=<qr>` | phone | A scan. Valid token: device cookie + 5-minute ticket cookie, 302 to `/j/<id>`. Otherwise 302 to `/j/<id>?e=expired` or `?e=closed`. |
| `GET /api/<id>/ws?role=host\|screen\|phone` | each role | WebSocket (Hibernation API). Cookie for the role required, `Origin` must match. |
| `GET /api/<id>/state?role=...` | each role | The same snapshot over plain HTTP. |
| `POST /api/<id>/register`, `/edit` | phone | Register needs the ticket cookie. Edit needs only the device cookie. `GET /api/<id>/me` reads back the device's own entry. |
| `POST /api/<id>/host/<cmd>` | host | `lock`, `unlock`, `spin`, `resolve`, `remove`, `divisions`, `rotate-link`, `purge` (body `{"confirm":"DELETE"}`). |
| `GET /api/<id>/host/export` | host | JSON export with Employee IDs and the verified chain. |
| `GET /api/<id>/audit` | host or projector | The hash-chained log and its verification result. |

All POSTs check `Origin`. Request bodies are capped at 2 KB while streaming. Every response is `Cache-Control: no-store`, `nosniff`, `Referrer-Policy: no-referrer`; pages add a strict CSP and `X-Frame-Options: DENY`.

### Cookies (all HttpOnly, per event)

| Cookie | SameSite | Lifetime | Value |
|---|---|---|---|
| `wow_h_<id>`, `wow_s_<id>` | Strict | 12 h | The link token itself, re-verified against the current epoch on every request, so a rotation kills it. |
| `wow_d_<id>` | Lax | 24 h | `<deviceId>.<HMAC>`: a device identity, only ever issued by a valid QR scan. |
| `wow_t_<id>` | Lax | 5 min | `<deviceId>.<issuedAt>.<HMAC>`: the proof of presence needed to register. |

Device and ticket cookies are Lax, not Strict, because the scan is a cross-site navigation from the camera app; a Strict cookie would not be sent on it and every rescan would look like a new device.

### WebSocket messages

Server to client: `snapshot` (`v` = audit sequence number, `serverTime`, `role`, `head`, `view`, plus `qr` for the projector), `token` (projector only, each rotation), `draw_start` (projector and host only: `n, winnerSlot, poolSize, u, spins, durationMs, startAt, serverTime`), `pong`, `purged`. Client to server: `{t:"ping", c}` (clock sync, echoed with the server time) and `{t:"snapshot"}` (resync). Anything else is ignored; messages over 256 bytes or over 60 per minute close the socket.

Views: host gets `hostView` (names, IDs, everything); projector gets `publicView` (names and labels, no IDs) plus the QR token; a phone gets `phoneView` (its own entry, counts, resolved winners). A phone learns the pending winner only when the alarm fires at the end of the animation (`startAt + durationMs`).

### One alarm, two jobs

REGISTRATION: mint a new QR token every 2 minutes. DRAWN: wake at the end of the animation and broadcast so phones pass the reveal time. No other phase has an alarm. The next alarm time is computed by `nextAlarmAt` in the core and only moves forward, so it cannot loop.

### Decisions and findings

- **Secret-link checks are in the DO, not the Worker**, because the epoch is stored there. The Worker routes by event id format only.
- **Stale sockets after a link rotation.** In local `wrangler dev`, a server-initiated `close()` is dropped for a WebSocket that has not yet sent any message of its own (observed with an idle socket; it works once the client has sent one, for example the clock-sync ping). The runtime behaviour in production was not verified. So the security property does not depend on the close frame: every host and projector socket records the epoch it connected under, and all broadcasts skip sockets from an older epoch. Real clients should send a `ping` right after connecting, which they need for clock sync anyway.
- **Purge** drops all rows (`storage.deleteAll()`), recreates the schema, and writes a tombstone: the event row (phase `PURGED`) and a single `purged` audit record with counts only.
- **Database guarantees**, in addition to the core's checks: `emp_id` must be 8 ASCII digits stored as text (CHECK); partial unique indexes give one live entry per Employee ID and per device (a removed entry releases both); the audit table rejects UPDATE and DELETE through triggers.
- **Rate limits** (in memory, per Durable Object; they reset if the object is evicted, the hard caps live in the data): 10 registration or edit attempts per minute per device, 300 per IP, 120 scans per IP, 30 failed secret-link attempts per IP.
- **Static asset headers (added in milestone 3).** Files served straight from Workers Assets (`/qr.js`, `/ui.css`, the page files) never pass through the Worker, so they would have had no `nosniff` and no CSP. `public/_headers` applies the same security headers and the same strict CSP to every static file, and a unit test fails if its CSP drifts from `src/http.js`. Integration tests check `/qr.js` (served as JavaScript) and direct hits on `/join`, `/host` and `/screen`.

## 21. Join page (as built in milestone 4)

Files: `public/join.html` (static skeleton), `public/join.js` (DOM and networking), `public/join-logic.js` (pure decisions, unit-tested in Node), `public/ui.css` (shared stylesheet). No framework, no build step, no inline script or style.

### What a phone sees

| Situation | Screen |
|---|---|
| Valid scan, registration open, no entry | The form: Name, Employee ID, Division. |
| Has an entry | "You are in!": the wheel label, name, division, a live count of sign-ups, a status block, and "Edit my details" while registration is open. |
| Opened `/j/<id>` with no scan, or `?e=expired` | "Scan the QR code to join" / "That QR code has expired". No form. |
| Registration closed (`?e=closed`, or locked while visiting) | "Registration is closed". No form, ever. |
| Host removed this phone and banned it | "This phone cannot sign up. Please see the host." Updates live. |
| Event data deleted | "This event has ended". |

The status block follows the event: registration open, list locked, "The wheel is spinning", then (only after the animation ends, as the server decides) the winner's name and division. If the winner is this phone: "That is you! Show your ID card to the host." Resolved winners collect under "Drawn so far".

### Behaviour worth knowing

- **The form is the Employee ID rule in one place.** `type="text" inputmode="numeric" maxlength="8"`, never `type="number"`, sent as a string, trimmed only. A local pre-check gives instant feedback; the server's answer always wins and is shown next to the right field. "ID already registered" says to see the host and keeps everything typed.
- **A half-typed form is never thrown away.** Snapshots update the sign-up count, and the division list if the host edits it (keeping a still-valid choice), in place. The status box and winners list are rebuilt only when their content changes, so other people joining does not re-animate them.
- **Live link.** After the first state fetch the page opens the phone WebSocket, sends a `ping` straight away, then every 25 s; no `pong` within 10 s closes the socket. It reconnects with 1 s, 2 s, 4 s... up to 15 s, resyncs when the tab becomes visible or the network returns, and shows "Reconnecting..." only if it lasts over 3 s. Snapshots older than the one on screen are ignored.
- **Untrusted text.** Everything from the server goes in with `textContent` or a text node. The DOM helper refuses a `style` property. Static tests forbid `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, `DOMParser`, inline handlers, inline `<script>`/`<style>`, `style=` attributes and any other-origin URL anywhere in `public/`.
- **The page never shows an Employee ID**, except in the edit form, where a phone reads back its own entry.
- **No draft storage.** Nothing is kept in the browser between visits.
- **Event name.** Shown next to the brand only when it differs from the default.

### Accessibility and design

Mobile-first, one 30 rem column with 16 px gutters, 16 px inputs (no iOS zoom), 48 px touch targets, system fonts only, light and dark themes, `prefers-reduced-motion` respected, visible focus ring, focus moved to the new heading after a screen change, labelled controls, errors tied to fields with `aria-describedby`/`aria-invalid`, `role="status"` and `role="alert"` for live messages. Colour tokens are contrast-checked in both themes by a unit test (text 4.5:1, control borders and focus ring 3:1). axe-core runs against every screen in both themes (WCAG 2.0/2.1 A and AA plus best practice) with zero violations.

### Testing

- Unit: `test/join-logic.test.js` (decisions, messages, pre-check, reconnect timing), `test/static-pages.test.js` (the source rules above), `test/ui-css.test.js` (contrast).
- Browser: `integration/join.it.js` drives mobile-sized Chromium (Playwright) against the real Worker and Durable Object: scan to form, validation, duplicate ID, expired ticket, expired and closed scans, XSS strings, bidi characters, 320 px wrap, half-typed form, division edits, edit then live lock, removal and ban, the full spin and reveal with a winner and a loser, connection loss and catch-up, keyboard order, 200% text, and axe. Set `WOW_SHOTS=<folder>` to save a screenshot of each state.
- One-time setup on a new machine: `npx playwright install chromium`.

## 22. Wheel and projector screen (as built in milestone 5)

Files: `public/wheel.js` (geometry and canvas renderer), `public/screen-logic.js` (pure decisions), `public/screen.js` (page controller), `public/screen.html`, `public/screen.css`, and `public/dom.js` (the text-only DOM helper now shared with the join page). The screen is opened from the secret projector link (`/s/<id>/<token>`).

### The wheel

- **Geometry.** The pointer is at the top; slice 0 starts there and slices run clockwise; a positive rotation turns the wheel clockwise. The final rotation is `spins * 2pi - (index + u) * 2pi / count`, which puts fraction `u` (0.1-0.9) of the way through the server's chosen slice under the pointer. Equal slices, no gaps, whatever the count. The animation is ease-out quart over `durationMs`.
- **The server's pick is a slot, not a name.** `winnerSlot` is an index into the entrants still in the pool, in wheel order (the order frozen at lock). The public view lists them sorted by slot. The host view lists entries in registration order, so anything that needs wheel order must sort by `slot` (the host console in milestone 6 must do the same).
- **Colours.** Okabe-Ito, one per division in the division list's order (a longer list reuses them lighter, then darker). A unit test simulates protanopia, deuteranopia and tritanopia: the closest pair of the seven stays 16-26 apart in CIELAB. Label text is black or white, whichever has 4.5:1 or better on its slice.
- **Labels.** Radial, reading outwards from the hub. Font size is `min(10% of the radius, 80% of the slice's width at 65% of the radius)`, about 33 px for 50 names on a 1080p screen. Long names are cut with an ellipsis by `measureText`; text never leaves the wheel. Above 100 slices radial labels would be unreadable, so the slice under the pointer is called out in a box instead.
- **Joining and leaving.** New slices grow in and removed ones shrink away over about half a second, keeping their place; other slices do not reshuffle. Before a spin everything snaps to its final width (the spin's geometry assumes equal slices).
- **Drawing.** The wheel is drawn once to an off-screen bitmap and rotated per frame, so a spin costs one `drawImage` per frame. After the animation the winning slice is outlined and the others are dimmed.

### Playing the spin from the server's timing

The server sends `draw_start { n, winnerSlot, poolSize, u, spins, durationMs, startAt, serverTime }` (and the same data as `pendingDraw` in snapshots). The screen derives everything from `startAt` and the current server time, so:

- **Clocks.** The page pings the server (three quick pings on connect, then every 10 s). The sample with the shortest round trip gives the offset between the two clocks. A screen whose clock is 90 s fast still plays the spin on schedule (tested).
- **Catching up.** A screen that opens mid-spin resumes at the right angle; one that opens after the end shows the result at once. Every screen ends at exactly the same angle, whatever it started from.
- **No spoilers.** The winner's name is not in the page until the animation has ended. During the 1.5 s lead-in the state is `waiting`, then `spinning`, then `done`.
- **Resolution.** Confirm: the card says "Winner confirmed" and the slice shrinks away. No-show: the card shows the reason, the no-show list gains the entry and the slice shrinks away. The card clears when the next spin starts.

### The page

Right column by phase: QR code and live count while registering; the locked list with its hash before the first draw; the result card plus winners and no-shows once drawing begins; "All done"; "This event has ended". A legend always shows the divisions, their colours and how many are on the wheel. Footer: short audit chain head, short locked-list hash, key hints.

- **QR panel.** The QR encodes `<origin>/j/<id>?t=<token>`, is about 40% of the screen height (about 9 px per module at 1080p) on a white quiet zone, and a countdown bar shows the time to the next rotation. The new code appears within about 2 s of the server rotating it (tested with the page's own resync timer deliberately out of step, which found that "it changes eventually" was not a strong enough test).
- **Log panel, key `L`.** Every audit record as a sentence, newest first, with "chain verified" and the head hash, refreshed while open. `Esc` closes it. `F` toggles full screen.
- **Locked list.** Up to 24 names show the division in words beside each; above that it is name plus colour dot only (the legend names the colours), because three columns have no room for both.
- **Always dark**, with type sized from the screen height. Verified at 1280x720, 1366x768, 1920x1080 and 3840x2160: no scrolling, no clipped panel, a wheel at least 85% of the height.
- **A replaced link.** If the host rotates the links, the old projector says so instead of freezing. A periodic resync request notices a socket that has gone silent even when the runtime drops the close frame (see section 20).
- **Wake lock** is requested so the projector computer does not sleep.
- **Test hooks.** The canvas carries `data-count`, `data-rotation`, `data-state`, `data-under-pointer`, `data-winner-slot` and `data-qr-token`, which the browser tests read. None of them contains anything the screen does not already show.

### Testing

- Unit: `test/wheel.test.js` (landing on the right slice for every index at every size up to 300 and 20,000 random draws, easing, geometry, colour-blindness simulation, label fitting), `test/screen-logic.test.js` (clock alignment, spin playback, panels, results, log sentences), plus the contrast and source-rule suites extended to the new files.
- Browser (`integration/screen.it.js`, real Chromium against the real Worker and Durable Object): the renderer alone with a unique colour per slice, reading the pixel under the pointer for 1 to 300 slices; every slice drawn and in order; labels never overflow and nothing is painted outside the wheel; slices animating in and out; then the page: the QR decoded off the screen with a phone following it, live names, the locked list and hash, a full draw with the pixel under the pointer matching the server's winner, a skewed clock, a screen joining mid-spin, hostile names, the log panel, a replaced link, 50 people on a 1080p screen, four screen sizes, and axe in every state. Set `WOW_SHOTS=<folder>` to save screenshots.

## 23. Host console (as built in milestone 6)

Files: `public/host.html`, `host.js` (page controller), `host-logic.js` (pure decisions, unit-tested), `host.css`, and `live.js` (a reconnecting WebSocket, shared by all three pages since milestone 7). The page is opened from the secret host link, which becomes an HttpOnly cookie and leaves the address bar.

### Design: one thing at a time, in plain words

The host is a volunteer who may not be comfortable with technology, so the page shows the current **step** ("Step 1 of 3: People are signing up"), a sentence saying what to do, and only the buttons that make sense now:

| Step | Main button(s) |
|---|---|
| People are signing up | Lock the list (disabled with a reason until someone has signed up) |
| The list is locked | Spin the wheel; Unlock so more people can join (only before the first spin) |
| The wheel is spinning | nothing to press |
| Check the winner's ID | Their ID matches: confirm the winner; Not here, or the ID does not match |
| Drawing winners | Spin the wheel |
| All done / deleted | none |

Every action that cannot be undone asks first, in a dialog that says what will happen. Dangerous questions start with Cancel focused, Escape cancels, and focus returns to the button that opened the dialog. Messages are everyday sentences with no codes or jargon (a test scans every page state for technical words), they say what to do next, and a failed action says nothing was changed. Success messages belong to the moment they were written for and disappear when the situation moves on.

### The winner check

After a spin the winner appears on the host's screen at the same moment the wheel stops on the projector (the host page aligns its clock the same way, tested within 1.5 s). The card shows the full name, the division, and the **Employee ID in large monospace text** to compare with the physical card. Confirming asks again, naming the person and the number. A no-show needs a reason (presets, or the host's own words), which is shown on the projector and kept in the log. There is no Spin button while a draw is open, so there is no way to re-roll from the interface (the server refuses it as well).

The server's pick is an index into the entrants still on the wheel **in wheel order**. The host's own entry list is in registration order, so the console sorts by slot; a unit test checks it names exactly the entrant the real core drew, for every possible pick.

### What the host can do

- **People.** A live list with Employee IDs as text, a search by name, division or any part of an ID (leading zeros optional), and wheel position once locked. Before lock, **Remove...** asks for a reason (presets or free text) and offers to block that phone from signing up again (ticked by default, for the ID-squatter case); the Employee ID becomes free for its real owner. After lock nobody can be removed from the list; a no-show is the only way off.
- **Division list.** One division per line, editable until lock, with plain-words errors (a division with people in it cannot be dropped).
- **Lock and unlock.** Lock explains that nobody else can join and that unlocking is possible until the first spin; unlock warns that the wheel will be shuffled again.
- **Replace the links.** Asks first, shows the new projector and host links once (with Copy buttons) and keeps working: the page restarts its live connection with the new cookie. The old projector says its link is no longer valid.
- **Download a copy.** A real file with everyone's name, Employee ID (as text) and division, the draws, and the log with its verification result.
- **Download a copy and delete.** The banner "Names and Employee IDs are still stored. When the event is over, download a copy and then delete them" stays on screen in every phase until the data is gone (non-negotiable 12). The dialog walks through three steps: download the copy, tick "I downloaded and saved it", and type `DELETE` in capitals; the delete button stays disabled until both are done (lower case, extra spaces and "yes" are all refused). Afterwards the page, the projector and every phone say the event has ended and no name or ID is left on any of them.
- **What has happened so far.** The log as sentences, with "the log is complete and unchanged".

### Findings fixed along the way

- **A deleted event was not shown.** Deleting restarts the audit log, so the snapshot version number goes backwards, and all three pages ignored "older" snapshots: the projector and phones would have kept showing the names. There was no test of deleting on those pages. `shouldApplySnapshot` now always accepts a snapshot of a deleted event, and the delete test checks the host, the projector and a signed-up phone.
- **Focus lost after closing a dialog.** Disabling every button during a flow meant the button that opened a dialog could not take focus back. Buttons are now greyed out only while a request is in flight.
- **A phone layout bug found by looking at a screenshot:** the table caption collapsed to one letter per line. Now it has a test.

### Testing

- Unit: `test/host-logic.test.js` (wheel order and the winner against the real core, search, the people list, steps, buttons, reasons, divisions, the delete safeguards, error wording), plus the contrast tests for the new danger and warning colours.
- Browser (`integration/host.it.js`, real Chromium against the real Worker and Durable Object, 25 tests): first look and a bad link; live people and search; the phone layout; the whole squatter flow including Cancel, Escape and focus; blocking or not blocking the phone; the division list; lock, cancel and unlock; a full draw (spin, wait, compare the ID, confirm, no-show, finish); the double-click guard and the same-moment reveal as the projector; a page refresh mid-draw; replacing links; the download; every delete safeguard and the result on the projector and a phone; the banner in every phase; hostile names; jargon scan; reconnecting; keyboard use; and axe in every state, dialogs included, in both themes. Set `WOW_SHOTS=<folder>` to save screenshots.

## 24. Hardening, export and deletion (as built in milestone 7)

The full review is `docs/security-review.md`. What was built:

### Spreadsheet export (`src/core/export.js`, host only)

`GET /api/<event>/host/export?format=csv&sheet=people|draws` (JSON stays the default). UTF-8 with a byte order mark so Excel reads accents, CRLF line ends, every cell quoted, times as ISO 8601. Two protections:

- **Leading zeros:** the Employee ID is written as `="00002991"`, a formula that yields text. It is the only formula the file ever contains, and the value must be exactly 8 digits or the export throws.
- **Formula injection:** any untrusted text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return (or a full-width look-alike, also after leading spaces) gets a leading apostrophe.

The host console offers both sheets under "Download as a spreadsheet". Unknown sheet or format gives `400`.

### Response headers

Sent by the Worker on every response (`SECURITY_HEADERS` in `src/http.js`) and by Workers Assets for static files (`public/_headers`); a unit test fails if they differ: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Strict-Transport-Security: max-age=31536000`, a `Permissions-Policy` that switches off camera, microphone, geolocation, payment, usb, bluetooth and serial (and leaves wake lock and full screen alone for the projector), `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` `same-origin`, plus the existing CSP and `Cache-Control: no-store` on dynamic responses.

### Create-key protection (`src/new-gate.js`)

A small Durable Object (`GATE`, migration `v2`) keeps in-memory counters of **failed** keys at `/new`: 10 per visitor address and 50 in total per 10 minutes. A correct key never counts. Over the limit: `429` with `Retry-After`. If the object is evicted the counters reset, which is fine for a rate limit. `/new` also refuses (`not_configured`) unless `MASTER_SECRET` has 32 or more and `CREATE_KEY` 24 or more characters.

### Errors

`export default { fetch }` wraps the router: any unexpected error returns `500 {"ok":false,"error":"internal"}`. Logging goes through `safeErrorText` (masks any run of 8 or more digits, strips control characters, caps at 200 characters, never throws), so an Employee ID cannot reach a log through an error message.

### One reconnecting socket for all pages

The join and projector pages now use `public/live.js` like the host console, instead of their own copies. Their existing browser suites were the safety net and all pass.

### Offline fallback

`scripts/fallback-draw.js` (section 14). Pure rules (`loadPool`, `drawNext`, `settle`, `replay`) are exported and unit-tested; the interactive loop is tested in process and as a real child process.

### Optional test-only setting

`QR_ROTATE_MS` (a Worker variable) can shorten the QR interval so the real-time tests finish in seconds. Values outside 5 seconds to 10 minutes, or not whole numbers, are ignored. Production leaves it unset: 2 minutes.

### Testing added

- `test/model.test.js`: 1,500 seeded random sequences of up to 70 actions (valid and invalid registrations, edits, removals, division changes, lock, unlock, draws, settlements, link rotation, purge) through the real core and a real SQLite store. After the steps it checks, among others: IDs are 8-digit text and unique among live entries, devices and labels are unique, nothing is added outside registration, slots are `0..n-1` and the list hash matches, no one wins or is drawn twice, a no-show is removed with its reason, the pool shrinks by exactly one per settlement, no Employee ID appears in any public view, phone view or audit event, previous states are never mutated, a failed action changes nothing and writes nothing, the audit chain verifies, and the database equals memory. A purge follows the Durable Object's path (new database, new log). A coverage check makes the test fail if the random walk stops reaching draws, winners, no-shows, finished or deleted events. Checked by breaking the rules on purpose.
- `test/store.test.js`: hostile strings that skip validation round-trip and the tables survive.
- `test/export.test.js`, `test/fallback-draw.test.js`, and header, secret-length and error-text tests in `test/http.test.js` and `test/auth.test.js`.
- `integration/hardening.it.js` (real Worker and Durable Object, 11 tests): headers on every kind of response, WebSocket origin check, the create-key throttle, weak-secret refusal, about 5,900 anonymous requests, 200 at `/new`, 100 phone bodies, 350 host commands, hostile WebSocket frames, and the at-rest check after a purge.

### Found on the first real deployment: a request loop in the host's log panel

A rehearsal on the deployed site used 23,530 of the 100,000 daily requests in about 45 minutes (8.7 a second, all `200`, all from the host's own network). Every local test had been quiet. Cause, in `public/host.js`: opening "What has happened so far" made `paintActivity` build a new `<details open>`; setting `open` fires a `toggle` event; the handler fetched the log again whenever the panel was open; the fetch repainted the panel. So the page asked for the log as fast as the network allowed (about 9 a second from Singapore, about 70 a second on localhost). Fix: the handler fetches only when the host really changes the panel from closed to open. Regression tests (`integration/host.it.js`, "the page stays quiet") count requests with the log open (one fetch, then none) and check the log still updates when something happens. Checked by putting the bug back (298 requests in 4 s). The probe now opens this panel too. Lesson: the tests checked what pages showed, not how often they talked to the server; the probe and these tests now do.
