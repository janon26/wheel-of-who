# Wheel Of Who? Design Decisions (from grill session, 2026-12-14)

See `docs/technical-plan.md` for the full technical plan.

## Goal
A wheel-of-names clone where people in a room scan a QR code and register themselves. It must be fair, with no loopholes. Everything must be free to run.

## Decisions

**Setting and scale**
- Live in a room: the wheel is on a projector and people scan a QR code shown on the screen.
- About 50 people, occasional events. This is well inside free tiers.
- Audience is the whole Pharmacy department, split into divisions.

**Divisions (dropdown values)**
1. CSSR
2. Inpatient
3. Outpatient
4. OR
5. MedExpress
6. Clinical Pharmacy
7. Warehouse

**Employee ID format**
- Exactly 8 digits, for example `00002991`.
- Leading zeros are real digits. The ID is always handled as text, never as a number, so `00002991` is never turned into `2991`.

**Registration**
- Fields: Name, Employee ID (8 digits), Division (a dropdown of the 7 divisions above, seeded by default and host-editable until lock).
- One entry per Employee ID. A device token (cookie plus localStorage) and rate limiting add friction, but ID uniqueness is the real check.
- No roster upload. The ID is not validated against a list at signup. It is checked physically (the winner shows their ID).
- ID squatting (someone registers with a coworker's ID first): the blocked person sees "ID already used, see the host". The host checks the physical ID at the door, removes the squatter, and the action is logged. Removing an entry bans that device from registering again by default (the host can switch the ban off, for example for an accidental duplicate), and the ID is freed for its real owner.
- Because 8-digit IDs are easy to guess, the ID is a uniqueness key, not proof of identity. The physical ID check is the real identity check.

**Presence**
- The QR code contains a rotating token that refreshes every 2 minutes (changed from 30 s on 2026-12-16 so people who are not used to scanning codes are never rushed). The previous code is still accepted, so a scan is valid for 2-4 minutes. A photo sent to someone elsewhere still goes stale, just more slowly: the window for relaying one is now up to 4 minutes instead of 60 s, and the physical ID check on the winner is the backstop.
- The phone page is written for people who are not comfortable with technology: no countdowns or time pressure in its messages, an expired code is "not a problem, scan the one showing now", and the first-visit message says exactly what to open and tap.

**Lifecycle**
- The host presses Lock. This freezes the entrant list.
- Latecomers see "registration closed".
- The locked list is shown on screen before the first spin.

**Host**
- The host is a volunteer pharmacist, authenticated by a secret link (no password).

**Fairness**
- Equal odds. The winner is picked on the server with a cryptographic RNG (`crypto.getRandomValues`, with rejection sampling to avoid modulo bias).
- The server picks first. The animation then lands on the chosen winner, so the visuals can never influence the result.
- Past winners are removed from the pool. This lasts per event only, until the host resets or starts a new event.
- Public audit log: the locked entrant list, each pick, each removal, and each re-draw. It is shown on screen and exportable. It carries full names, labels and divisions, never Employee IDs. Changes to the division list are logged too.

**Winner flow**
- The winner shows their physical ID.
- If they are a no-show or fail the check, the host taps "No-show / ID failed". That person is removed, the action is logged, and a fresh server-side draw runs on the remaining entrants.

**Display on the projector**
- A classic wheel-of-names style wheel, readable at ~50 names.
- Name plus Division. Slices are colored by division (7 colors) with a legend.
- Duplicate names are disambiguated automatically (for example Mark R. and Mark T.). These short labels are what the wheel slices show, because space is tight.
- Full names are public (decided after milestone 1): the winner card, the entrant list, the winners/no-show lists and the public audit log all show the full name next to the label. Phones and the projector get both.
- The Employee ID is never shown to the room. Only the host can see it.
- A name that contains a run of 8 or more digits is rejected at signup, because it is almost certainly an Employee ID typed into the wrong box and it would be published.

**Data retention**
- Entrant data is deleted manually by the host (export, then delete).

**Stack**
- Cloudflare Workers plus Durable Objects (free tier). One Durable Object per event holds the state and the websockets.
- The entrant list, locks, and logs live in that object.

**Naming**
- Project name: Wheel Of Who? Repo name: `wheel-of-who`.

**Implementation choices made in milestone 1 (confirmed 2026-12-15)**
- SHA-256 for the audit chain and list hash is a small synchronous pure-JS implementation, not `crypto.subtle`. WebCrypto is async-only, and an `await` between reading and writing state could let another request interleave inside the Durable Object. It is tested against the NIST vectors and `node:crypto`.
- The Employee ID rule (8 digits) is fixed in code. There is no per-event configurable pattern.
- Every uniqueness check on Employee ID ignores removed entries, so removing a squatter frees the ID.

## Still open
1. One deployment serving many events (the plan's default, assumed but not yet confirmed) or a fresh deploy per event.
