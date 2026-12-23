# Favorite Things Draft — Phone Edition: Build Contract

This file is the single source of truth that every part of the app is built against.
If something here is ambiguous, pick the simplest behavior consistent with it and note it
in your final report. Do not change this file; report proposed changes instead.

## What it is

A one-night web app for a Christmas gift exchange ("Favorite Things Draft"). It runs on the
host's M1 Mac for ~2 hours. By default it is served on the home Wi-Fi; `./start.sh --public` adds
a free Cloudflare Quick Tunnel (`https://<random>.trycloudflare.com`). Guests (NOT tech savvy) scan a QR code on the TV and use
their phone's normal browser. No accounts, no app installs.

Three kinds of screens:
- **Guest** (`/`) — phones. Join with a name, check in a gift, tap-to-rank, see own result.
- **Admin** (`/admin`) — the host's phone. PIN-protected. Moves the night through rounds, fixes things.
- **TV** (`/tv`) — a browser on the Mac shown on the TV. QR code, progress, the reveal.

## Hard constraints

- **Python 3.9 compatible** (the Mac may run Apple's /usr/bin/python3 3.9). No `match`, no
  `X | Y` unions evaluated at runtime, no 3.10+ stdlib APIs. `from __future__ import annotations` is fine.
- Dependencies limited to: `flask`, `waitress`, `segno` (see requirements.txt). Nothing else.
- Frontend: plain HTML + vanilla JS + CSS. **No CDN, no build step, no frameworks.** Must work in
  current iOS Safari and Android Chrome. ES2017-level JS is fine (async/await, fetch, template literals).
- **Live updates by polling only** (Quick Tunnels do not support Server-Sent Events). Guest and admin
  poll every 3 s, TV every 2 s. Every state response includes `version`; clients skip re-rendering
  when `version` is unchanged.
- Server binds `0.0.0.0:8000` (port 8000, never 5000 — macOS AirPlay uses 5000).
- All user-entered text is rendered with `textContent` (never innerHTML with user data).
- Draft math lives in `draft_logic.py` (already written, tested last year). Do not modify it.

## Rules of the draft (for reference — implemented by draft_logic.compute_draft)

1. Everyone ranks every gift except their own.
2. Gift score = average position it received (lower = more wanted).
3. Draft order: whoever brought the most wanted gift picks first; least wanted picks last.
4. Ties: more first-place votes wins, then random.
5. In draft order each person gets their highest-ranked gift still available.
6. If nothing they ranked is left (only possible for the last picker) they keep their own.

The draft order above decides who gets what, but the reveal is shown in a **random order** so it says
nothing about whose gift ranked where. The TV and guest pages explain rules 1, 3 and 5 as "How it works".

## Rounds (`phase`)

| phase      | meaning |
|------------|---------|
| `checkin`  | Guests join and check in their gift. Gift list can change. |
| `ranking`  | Gift list frozen. Guests rank and submit. |
| `locked`   | Rankings closed. Admin can run the draft (or unlock back to ranking). |
| `reveal`   | Draft has been run and saved. Admin advances the reveal one pick at a time. |

Transitions (admin only):
- `start_ranking`: checkin → ranking. Requires ≥ 2 gifts. On entering ranking, for every person who
  already has ranking rows (re-opened check-in case), append any gifts they have not ranked (excluding
  their own) to the bottom of their order in ascending gift-number order; if anything was appended,
  set `submitted_at = NULL` and `ranking_changed = 1` for that person.
- `reopen_checkin`: ranking → checkin.
- `lock`: ranking → locked. Allowed only when every **participant** (person who has a gift) has a
  submitted, complete ranking. Otherwise HTTP 400 `{"error":"not_all_ranked","missing":[names]}`.
- `unlock`: locked → ranking.
- `run_draft`: locked → reveal. Calls `compute_draft` once, shuffles the picks into a random
  reveal order, stores results (`pick` = position in the reveal, not the draft order), sets `reveal_step = 0`.
- `reveal_next`: in reveal, `reveal_step += 1` (max = number of picks).
- `reveal_back`: in reveal, `reveal_step -= 1` (min 0).
- `reset`: wipes all people, gifts, rankings, results; phase → checkin; keeps admin PIN.

People who joined but have no gift are NOT participants: they are ignored by lock and the draft,
and shown to the admin as "no gift yet".

## Data model (SQLite file `draft.db` in the app folder)

```
event(id INTEGER PRIMARY KEY CHECK (id = 1), phase TEXT, reveal_step INTEGER, version INTEGER,
      admin_pin TEXT, admin_token TEXT, results_text TEXT)
person(id INTEGER PRIMARY KEY, name TEXT, name_key TEXT UNIQUE, token TEXT UNIQUE,
       added_by_admin INTEGER DEFAULT 0, is_test INTEGER DEFAULT 0,
       submitted_at TEXT, ranking_changed INTEGER DEFAULT 0, created_at TEXT)
gift(number INTEGER PRIMARY KEY, owner_id INTEGER UNIQUE REFERENCES person(id),
     description TEXT, added_after_ranking INTEGER DEFAULT 0)
ranking(person_id INTEGER, gift_number INTEGER, position INTEGER,
        PRIMARY KEY (person_id, gift_number))
result(pick INTEGER PRIMARY KEY, person_id INTEGER, gift_number INTEGER, got_own INTEGER,
       own_gift_number INTEGER, own_avg_rank REAL, own_first_votes INTEGER)
```

- `name_key` = name stripped, lowercased, internal whitespace collapsed. Names 1–30 chars.
- Gift numbers are assigned as (max existing number + 1), starting at 1, inside a write lock /
  transaction so two simultaneous check-ins never collide. Deleting a person leaves a gap — gift
  numbers match physical cards on the table and must never be renumbered.
- Description: 1–40 chars, stripped.
- `version` increments on every write of any kind.
- `admin_pin` (6 random digits) and `admin_token` (random 32-hex) are created when the DB is first
  created and survive restarts and `reset`. On every startup the app writes the PIN to the file
  `.admin_pin` in the app folder (start.sh prints it).
- Results are written once by `run_draft` and never recalculated (the random tiebreak must not change).
  `results_text` = `draft_logic.format_results(...)` output, for the download.

## Identity

- Guest: joining sets cookie `ftd_token` (random 32-hex, `HttpOnly`, `SameSite=Lax`, max-age 1 day,
  NOT `Secure` — local http must also work). All guest API calls identify the person by this cookie.
- Admin: `POST /api/admin/login {"pin"}` sets cookie `ftd_admin` = `admin_token`. All `/api/admin/*`
  routes except login return 401 `{"error":"not_admin"}` without a valid cookie.

## HTTP API

All JSON. Errors are `{"error": "<code>", ...}` with a 4xx status. Clients show friendly messages
for known codes.

### Pages and assets
- `GET /` → `templates/guest.html`
- `GET /admin` → `templates/admin.html`
- `GET /tv` → `templates/tv.html`
- `GET /static/<file>` → static files
- `GET /qr.svg?u=<url>` → SVG QR code (segno) for `u` (must start with `http://` or `https://`,
  else 400). Dark modules black, light white, border 2. `Cache-Control: no-store`.
- `GET /healthz` → `{"ok": true}`

### Guest

`GET /api/state` → always 200:
```json
{
  "version": 12,
  "phase": "checkin",
  "me": null | {
    "id": 3, "name": "Ann",
    "gift": null | {"number": 7, "description": "cozy throw blanket"},
    "submitted": false,
    "ranking": [4, 2, 9],              // current saved order (may be partial or empty)
    "ranking_changed": false
  },
  "gifts": [{"number": 1, "description": "..."}, ...],   // ALL gifts, ascending number; no owners
  "counts": {"participants": 9, "submitted": 4},
  "reveal": null | {                     // only when phase == "reveal"
    "step": 3, "total": 9,
    "picks": [                           // first `step` picks, in pick order
      {"pick": 1, "name": "Ann", "gift_number": 2, "description": "...",
       "brought_by": "Ben", "got_own": false}
    ]
  },
  "my_result": null | {"pick": 3, "gift_number": 2, "description": "...",
                       "brought_by": "Ben", "got_own": false}   // only once their pick is revealed
}
```

`POST /api/join {"name", "reclaim": false}`
- New name → creates person, sets cookie, 200 `{"ok": true}`.
- Name taken and `reclaim` false → 409 `{"error":"name_taken","name":"<existing display name>"}`.
- Name taken and `reclaim` true → issues a new token to that person (old phone loses access), sets cookie, 200.
- Allowed in any phase.
- If the caller already has a valid cookie for a different person, joining simply switches identity.

`POST /api/gift {"description"}` (needs cookie)
- Only in `checkin`, else 409 `{"error":"checkin_closed"}`.
- No gift yet → assigns next number. Has gift → updates description (number unchanged).
- If the event has been in `ranking` before (any person has ranking rows), set `added_after_ranking = 1` on a new gift.
- 200 `{"ok": true, "number": 7}`.

`PUT /api/ranking {"order": [4, 2, 9], "submit": false}` (needs cookie)
- Only in `ranking`, else 409 `{"error":"ranking_closed"}`. Person must have a gift, else 409 `{"error":"no_gift"}`.
- `order`: distinct gift numbers, none equal to own gift, all existing gifts. May be partial when `submit` is false (autosave).
- `submit: true` requires `order` to be exactly all gifts except own → sets `submitted_at`, clears `ranking_changed`.
  Incomplete → 400 `{"error":"incomplete_ranking"}`.
- Saving with `submit: false` clears `submitted_at` (they are editing again).
- Invalid numbers / duplicates / own gift → 400 `{"error":"invalid_ranking"}`.
- Replaces all of the person's ranking rows. 200 `{"ok": true}`.

### TV (no auth)

`GET /api/tv/state` →
```json
{
  "version": 12, "phase": "ranking",
  "gifts": [{"number": 1, "description": "..."}],
  "people": [{"name": "Ann", "has_gift": true, "submitted": true}],   // participants + no-gift joiners, sorted by name
  "counts": {"participants": 9, "submitted": 4},
  "reveal": null | { same shape as guest reveal }
}
```

### Admin (cookie `ftd_admin`)

`POST /api/admin/login {"pin"}` → 200 + cookie, or 401 `{"error":"bad_pin"}`.

`GET /api/admin/state` →
```json
{
  "version": 12, "phase": "ranking", "reveal_step": 0,
  "local_url": "http://Your-Mac.local:8000",   // from env LOCAL_URL, else built from hostname
  "local_ip_url": "http://192.168.1.20:8000" | null,          // from env LOCAL_IP_URL
  "people": [
    {"id": 3, "name": "Ann", "gift_number": 7 | null, "description": "..." | null,
     "submitted": true, "ranking": [4, 2, 9], "ranking_complete": true,
     "added_by_admin": false, "is_test": false}
  ],                                   // sorted by gift number, people without gifts last
  "gifts": [{"number": 1, "description": "...", "owner": "Ann"}],
  "counts": {"participants": 9, "submitted": 4},
  "results": null | [                  // after run_draft, full list regardless of reveal_step
    {"pick": 1, "name": "Ann", "gift_number": 2, "description": "...", "brought_by": "Ben",
     "got_own": false, "own_gift_number": 7, "own_avg_rank": 1.75, "own_first_votes": 3}
  ],
  "stats": null | [                    // reveal phase, admin only: most to least wanted gift
    {"place": 1, "tied": false, "name": "Ann", "own_gift_number": 7, "own_description": "...",
     "own_avg_rank": 1.75, "own_first_votes": 3, "received_number": 2, "received_description": "...",
     "choice": 1}                      // where the received gift was on their list; null = kept own
  ]
}
```

`POST /api/admin/action {"action": "<name>"}` where action ∈
`start_ranking | reopen_checkin | lock | unlock | run_draft | reveal_next | reveal_back | reset |
add_test_guests | fill_test_rankings`
- Wrong phase → 409 `{"error":"wrong_phase","phase":"<current>"}`.
- `start_ranking` with < 2 gifts → 400 `{"error":"need_two_gifts"}`.
- `lock` per rules above.
- `add_test_guests` (checkin only): creates 5 people named "Test Guest N" (N continuing from existing
  test guests) with `is_test = 1`, each with a gift described "Test gift N".
- `fill_test_rankings` (ranking only): every `is_test` participant gets a random complete ranking, submitted.
- 200 `{"ok": true}` (plus the new state is fetched by polling).

`POST /api/admin/person {"op": "add"|"edit"|"remove"|"set_ranking", ...}`
- `add {"name", "description"}` — creates person (`added_by_admin = 1`) and gift. Gift creation follows
  the same phase rule as guests (checkin only; otherwise the person is created without a gift and the
  response is 200 with `"gift": false`). Name taken → 409 `name_taken`.
- `edit {"id", "name"?, "description"?}` — rename (uniqueness enforced) and/or change gift description (any phase before `reveal`).
- `remove {"id"}` — allowed in checkin/ranking/locked. Deletes the person, their gift, their ranking rows,
  and removes their gift from everyone else's ranking (closing up positions). Anyone whose ranking lost
  a gift keeps their submitted state only if their ranking is still complete.
- `set_ranking {"id", "order"}` — same validation as the guest submit; sets it as submitted. Ranking phase only.

`GET /api/admin/results.txt` → `text/plain` attachment `favorite-things-draft-results.txt` = `results_text`. 404 if no draft yet.

## Files and owners

```
favorite-things-draft/
  SPEC.md              (orchestrator — read only)
  requirements.txt     (orchestrator)
  draft_logic.py       (orchestrator — do not modify)
  app.py               (backend agent)
  start.sh             (backend agent)
  tests/test_api.py    (backend agent)
  templates/guest.html (guest UI agent)
  static/guest.js      (guest UI agent)
  static/guest.css     (guest UI agent)
  templates/admin.html (admin/TV agent)
  static/admin.js      (admin/TV agent)
  static/admin.css     (admin/TV agent)
  templates/tv.html    (admin/TV agent)
  static/tv.js         (admin/TV agent)
  static/tv.css        (admin/TV agent)
  static/base.css      (orchestrator — shared look; page CSS may extend, not edit)
```

Templates are served as plain HTML (Flask `render_template` with no template variables needed);
they reference `/static/base.css`, their own CSS and JS.

## start.sh behavior (macOS, bash)

1. `cd` to its own folder. `set -euo pipefail`.
2. Pick Python: `/opt/homebrew/bin/python3` if it exists, else `python3` on PATH. Require ≥ 3.9 with a clear message.
3. Create `.venv` if missing and `pip install -r requirements.txt` (quietly); re-install if requirements.txt is newer than `.venv/.installed`.
4. With `--public` only: find `cloudflared` (PATH, then `/opt/homebrew/bin/cloudflared`); if missing, print how to install and exit.
5. If port 8000 is in use (`lsof -iTCP:8000 -sTCP:LISTEN`), say so and exit.
6. Export `LOCAL_URL="http://$(scutil --get LocalHostName).local:8000"` and `LOCAL_IP_URL` from
   `ipconfig getifaddr en0` (or en1) if available. Start the app in the background
   (`.venv/bin/python app.py`), wait for `/healthz` (up to 15 s).
7. Default (home Wi-Fi): the link is `LOCAL_IP_URL`, and `caffeinate -dims -w <app pid>` keeps the Mac awake.
   With `--public`: start `caffeinate -dims cloudflared tunnel --url http://localhost:8000` in the background with output
   to `.tunnel.log`; wait (up to 45 s) for a `https://*.trycloudflare.com` URL to appear in the log.
8. Print a clear banner: Guest link, TV link (`<url>/tv`), Admin link (`<url>/admin`), Admin PIN (from
   `.admin_pin`), backup local address, and "Press Ctrl-C to stop. The link stops working when you do."
   Copy the guest link to the clipboard (`pbcopy`) and `open "<url>/admin"` in the default browser.
9. `trap` INT/TERM/EXIT to kill both background processes. Then `wait` on the app (or the tunnel, with `--public`); if it exits
   unexpectedly, say so and tell the user to rerun `./start.sh` (data is safe in draft.db).
10. Plain `./start.sh` is home Wi-Fi only; `--public` adds the tunnel. `--local` is still accepted (same as default).

## UX rules for guest screens (non-tech-savvy users)

- Phone-first. Body text ≥ 18px, buttons ≥ 52px tall, full width. One job per screen.
- Only two things are ever typed: name and gift description. Everything else is a tap.
- Screens (choose from `state`):
  1. **Join** — `me == null`: "What's your name?" + Join. On `name_taken`: "Is this you, {name}?" with
     "Yes, that's me" (reclaim) and "No — I'll add my last initial".
  2. **Check in gift** — `phase == checkin`, `me.gift == null`: "What did you bring? A few words is fine."
     (40 char max, live counter) + Save.
  3. **Waiting** — `phase == checkin`, has gift: big "You're Gift #7" + "Grab card 7 from the stack and set it
     next to your gift." + small "Edit description" + "Ranking opens soon. 9 gifts are in so far." + browse list of gifts.
  4. **Rank** — `phase == ranking`, has gift, not submitted: tap-to-rank (see below).
  5. **Done** — `phase == ranking`, submitted: "You're all set. You can change your order until rankings are locked."
     + "Edit my order" (returns to Rank, prefilled).
  6. **Check-in closed** — `phase in (ranking, locked)` and no gift: "Check-in is closed. Find the host to add your gift."
  7. **Locked** — "Rankings are in! Watch the TV."
  8. **Reveal** — "Watch the TV!" until `my_result` appears, then big "You're getting Gift #4: cozy throw blanket"
     + "Brought by Ben" (or "You're keeping your own gift"). Below, the picks revealed so far.
- **Tap-to-rank + drag-to-reorder** (v2): two sections.
  - Below, "Tap the gifts in order — favorite first": unranked gifts as big cards (gift number +
    description); tapping one appends it to My order. (Unchanged.)
  - Top, "My order": one row per ranked gift, left to right: rank badge (1, 2, 3…) · gift number +
    description (may wrap to 2 lines) · ▲ ▼ buttons · ✕ remove button · grip handle (≡) at the far right.
    - **Drag**: only the grip starts a drag (SortableJS, vendored at `/static/vendor/Sortable.min.js`, with
      `handle` = the grip, `forceFallback: true`, `animation: 150`, auto-scroll near screen edges). The rest
      of the row scrolls the page normally. `touch-action: none` on the grip only. Rank badges renumber
      live while dragging; the dragged row looks lifted (shadow); the gap shows where it will land.
    - **▲ / ▼** move the gift up or down one place (▲ disabled on the first row, ▼ on the last).
    - **✕** sends the gift back to the unranked list. Tapping the row body no longer removes anything.
    - Grip, ▲, ▼, ✕ are real `<button>`s with aria-labels ("Drag to reorder", "Move up", "Move down",
      "Remove"); tap targets ≥ 40×40 px.
  - A short hint above My order once it has 2+ gifts: "Drag ≡ or use ▲▼ to change the order."
  - **Undo** takes back the last change of any kind (add, remove, move, drag); keep a stack of ~20.
  - **Submit** is disabled until every gift is ranked, then reads "Submit my order". Autosave
    (`submit:false`) after each change, debounced ~600 ms, so a refresh never loses progress. If
    `ranking_changed`: banner "A new gift was added at the bottom of your list. Move it if you want, then submit again."
  - Polling must never re-render My order while a drag is in progress.
  - The admin "Enter ranking" panel uses the same row controls and drag behavior.
- While the person is on the Rank screen, polling must NOT overwrite their local in-progress order. Only
  re-render from server state when phase changes or the gift list changes (then merge: keep their order,
  drop gifts that no longer exist, leave new gifts unranked).
- Network errors: keep the screen, show a small unobtrusive "Reconnecting…" line; never a blank page.
- Gift owners are never shown to guests before the reveal.

## Admin UX

- PIN screen if not logged in (numeric keypad input).
- Top: current round name + ONE big next-step button: checkin "Start ranking" · ranking "Lock rankings" ·
  locked "Run the draft" · reveal "Next pick" (disabled at end, then "Reveal complete"). Confirm dialogs
  (custom in-page, NOT `alert/confirm`) before Lock, Run the draft and Start over.
- Secondary buttons by phase: ranking "Reopen check-in"; locked "Unlock"; reveal "Back one pick".
- Progress line: "4 of 9 ranked" (ranking/locked). On a `not_all_ranked` error, list the missing names.
- People list: name, gift #, description, status chip (No gift yet / Not ranked / Ranked). Row actions:
  Edit (name + description), Enter ranking (ranking phase only; a tap-to-rank panel for that person),
  Remove (confirm).
- "Add someone without a phone" form (name + description).
- "TV screen" card (hidden on phones): "Open TV screen" opens `/tv` in its own window, or focuses the one
  already open without reloading it. If the pop-up is blocked, say so and show the TV link.
- Links section: Guest link (location.origin), TV link, backup local address(es) from state.
- After the draft: results table in reveal order (reveal #, name, receives #/desc, from).
- "Gift rankings" card: `stats` as a table plus the "Download results" link, hidden behind "Show rankings"
  on every page load.
- "Start over" card: "Reset the draft" (always visible, any phase, with a confirm dialog).
- Test tools (collapsed section at the bottom): Add 5 test guests · Fill test guests' rankings.

## TV UX

- Designed for a big screen viewed from across a room: huge type, high contrast, no scrolling.
- checkin: large QR (`/qr.svg?u=` + encodeURIComponent(location.origin)), the URL in text, "Scan with your
  phone camera to check in your gift", count of gifts, grid of gifts (number + description).
- ranking: QR (smaller) + "4 of 9 ranked" + participants' names with a check when submitted.
- locked: "Rankings are in!" + the three "How it works" rules.
- reveal: step 0 → "The draft is about to begin", "Picks are revealed in random order." + the
  rules. step k → the latest pick big: "Reveal 3 · Dana gets Gift #9
  — cast-iron skillet · brought by Ben" (or "keeps their own gift"), with earlier ones under "Revealed so far".
  At step == total → full board of all picks.
- Full screen: a "Full screen" button (shown only outside full screen, while the mouse moves), the F key or a
  double-click. Re-rendering never leaves full screen.
- Poll every 2 s; if the request fails keep showing the last state.
