# Voice Receptionist — Rollout Checklist (ElevenLabs)

Companion to [voice-receptionist-plan.md](voice-receptionist-plan.md).
Platform switched from Vapi to **ElevenLabs Agents** (2026-12-16): Claude can
drive it directly through the connected MCP (agents, tools, voices, tests),
voices are first-party, and the test matrix can run as automated simulations.

**Decided:** AI answers every call, warm-transfer to Grant with whisper,
messages saved + texted, unknown callers offered the waitlist, read-only
(no bookings/payments by voice), no auto-text follow-up for now.

## Verified before build (2026-12-16)

- **Warm transfer with whisper: confirmed.** The native Twilio integration's
  `twilio_warm_conference_transfer` reads the agent's summary to the human
  BEFORE connecting ("receiver hears the agent's summary, then gets
  connected"). Requires the number to be imported via the native Twilio
  integration (not SIP). The caller hears a hold message meanwhile
  (`client_message`). No documented decline button — it's announce-then-
  connect; declining = hang up.
- **Not documented, must test in Stage 3:** what happens when Grant doesn't
  answer the transfer (the plan wants the agent to resume and take a
  message). If the platform can't do that cleanly, fallback design: agent
  says "Grant isn't picking up right now — can I take a message?" only
  AFTER a transfer attempt that rings out, or we skip live-transfer outside
  set hours entirely.
- **SMS safety on number import: almost certainly fine, verified at import
  time.** ElevenLabs "automatically configures the Twilio phone number with
  the correct settings"; its telephony is voice-only, so it has no reason to
  touch the Messaging webhook — but the docs don't say so explicitly.
  Mitigation built into Stage 4: screenshot the number's Voice AND Messaging
  configuration before import, compare after, and send a test text
  immediately. If Messaging ever changed, restoring the webhook URL from the
  screenshot is the one-setting fix. Rusty's SMS webhook target:
  the admin app's /api/webhooks/twilio (per the screenshot).

---

## Stage 0 — Grant's prerequisites (~10 min)

- [ ] **Pick the persona**: Rusty answers the phone, or a female receptionist
      with the same memory (needs a name).
- [ ] **ElevenLabs billing**: make sure the ElevenLabs account has a paid plan
      / credits suitable for Agents phone minutes.
- [ ] **Decide transfer hours**: try Grant's cell anytime, or only during set
      hours (message-only outside them)?
- [ ] **Screenshot the ranch number's Twilio config** — BOTH pages:
      Voice Configuration AND Messaging Configuration for (719) 258-1777.
      These are the rollback reference.
- [ ] **Create a Twilio API key** (Twilio console → Account → API keys) and
      keep the SID + secret handy — Grant enters these himself in the
      ElevenLabs dashboard at Stage 4 (ElevenLabs recommends an API key over
      the master auth token; Claude never handles the secret).

No Vapi steps anymore; the old admin Vapi line is unaffected and stays as is.

## Stage 1 — Build (Claude, via MCP + code)

DONE 2026-12-16. Persona decided: **Taylor**, female, upbeat American voice.
Launching message-only (no live transfer until Grant picks transfer hours).

- [x] `app/api/webhooks/elevenlabs/route.ts` in admin (under /api/webhooks so
      middleware lets it through; verifies its own `x-el-secret`, env
      `ELEVENLABS_TOOL_SECRET`): `lookup_caller` (also matches the waitlist),
      `availability`, `take_message` (paired rows into agent_messages channel
      `voice` — Rusty's back-office thread replays them, so he knows what
      Taylor took — plus an SMS to Grant)
- [x] Agent created: `agent_1401ma00qs6jfq7bpmq6934g6hj7`, main branch
      `agtbrch_0101ma00qteefr4bwt8scvsdd5ww`. Prompt carries the hard rules;
      greeting includes the AI disclosure. lookup_caller's phone parameter is
      bound to `system__caller_id`, so the model can't look up arbitrary numbers.
- [ ] `transfer_to_number` (twilio_warm_conference_transfer + whisper) —
      DEFERRED until Grant picks transfer hours
- [x] Fully separate from the old admin Vapi line (untouched)
- [x] Live webhook verified: availability ✓, unknown-caller lookup ✓, missing
      secret → 401 ✓ (admin 774ceac, Vercel READY)

Voice: launched on **Audrey** (`yL6pMwmWJMYjaFtnzY21`, warm Midwestern
call-center voice). Alternates for Stage 2: **Porter** (`fh4Z6fexOfOKioQPKJ06`,
made for receptionists), **Leslie** (`nDLCa8dgpluumuIvnoS2`, confident &
friendly). Swappable anytime.

**Owner mode (added 2026-12-16, admin 2c061cd):** when the caller is Grant's
cell (ADMIN_SMS_TO), lookup_caller returns status `owner` and Taylor switches
modes — no sales talk, and she gets `ask_rusty`
(tool_4701ma018v5zetmrw08pmargezh9, 55s timeout): his spoken requests run
through the same full admin brain as Rusty's texts (runAgentTurn, channel
voice). Reads answer immediately; data-changing actions queue as pending and
still need Grant's YES by text. The phone parameter is bound to
system__caller_id AND re-checked server-side, so no other caller can reach it.

**Sales pitch + self-serve waitlist (added 2026-12-17, admin 29b7e00, agent
version agtvrsn_6901ma2e5p6xffpsq0z17y3p59g5):** after Grant's first browser
test. Prompt now sells all three programs — grass-finished, grain-finished,
and Wagyu as the limited annual run — and has Taylor ask which one and what
size. New `join_waitlist` tool (tool_0501ma2e58jset6br8298dc3a3zb): the same
write the website's waitlist form does, driven by voice. Phone is stamped from
system__caller_id; email optional (NOT NULL column satisfied by a
`caller-<digits>@phone.legacylandandcattleco.com` placeholder that marks the
entry phone-only). Banned callers get the website's quiet fake success;
duplicates are reported to Taylor instead of double-added; Grant gets an SMS
per signup. Validation paths verified live (missing name → 400, no
phone+no email → 400, no secret → 401); note the browser test widget has no
caller ID, so there Taylor must collect an email — the row then shows on the
admin waitlist page and can be deleted there after testing.

**Fast pass + pricing + referral tracking (added 2026-12-17, admin e1ad1d6,
portal 9730b63, agent version agtvrsn_9101ma2ff4h4ew99a9jbfet805k8):**
- `send_start_link` (tool_9701ma2fcx4yf0at0qb04a1jwhn5): creates (or reuses)
  the caller's customer record and sends their personal `/start/<id>` link by
  **text or email, caller's choice** — the same self-service the website
  offers, so NO approval gate (Grant's decision). Prompt walks the caller
  through the whole flow: pick share/date → sign buyer's agreement → deposit
  (Square card, or cash/check with emailed instructions) → cut-sheet email
  for halves/wholes → hanging-weight balance email → pickup scheduling.
  Banned → refused; existing customer → steered to /returning; existing
  prospect → link re-sent, record reused. Payments are **Square** (verified:
  Stripe fully retired on the portal, only tombstone comments + 2 retired
  DB columns remain; admin has zero Stripe references).
- `availability` now returns live per-program pricing (9 combos: grass/grain/
  wagyu × whole/half/quarter) with $/lb, deposit, typical totals, boxed
  take-home, + card surcharge — read from the same config table checkout
  charges. Prompt orders Taylor to quote prices only from this tool.
- Yield facts corrected to match the site (~50% of hanging): whole 325–390 lb
  boxed, half 165–195, quarter ~95 (≈22 steaks, half brisket, short ribs,
  40–50 lb ground, 4–5 ft³ freezer).
- `referral_source` column added to `customers` + `waitlist` (migration in
  portal repo, applied to prod 2026-12-17). Taylor asks every new caller how
  they found the ranch and passes it on join_waitlist / send_start_link.
- Signup alerts (waitlist joins, fast-pass sends) now go to Grant by EMAIL
  like the website's forms — no SMS (Grant's decision). take_message keeps
  its SMS. Verified live: availability returns real config prices;
  send_start_link guards tested. The actual text/email send paths need a
  real caller id — exercised by the Stage 3/4 live phone tests, not the
  browser widget.

**Returning-caller reorder + quarter yield fix (2026-12-17, admin 86d5655,
portal afc733f, agent version agtvrsn_2101ma2geag0ed3tk8wdawvwvfyx):**
- send_start_link now serves RETURNING customers too: refreshes their
  latest order's access token (ensureAccessToken, ≥30 days) and sends
  `/api/token/<t>?to=reorder` — the portal's token route learned the
  `reorder` destination. One tap, signed in, "Same as last time" seeds the
  whole funnel (size, program, name, address, pricing acknowledgment), so
  only the buyer's agreement + deposit remain. Taylor knows their last
  order from lookup facts and offers it by name. Security: the signed link
  only goes to the phone that called or the EMAIL ON FILE (never an address
  the caller dictates; invite-placeholder emails are refused → use text).
- Quarter yield corrected EVERYWHERE to Grant's number: 80–90 lbs of cuts,
  about half ground (40–45 one-lb packs). Fixed: Taylor's prompt, the
  webhook pricing lines, portal /quarter page (table total + meta), FAQ,
  homepage boxed estimates (BOXED_RANGE in shown-data), cut-sheet invite
  email, QUARTER_YIELD/QUARTER_STATS. Whole/half unchanged (325–390 /
  165–195 boxed).

## Stage 2 — Voice + greeting pick (Grant + Claude, ~15 min)

- [ ] Claude lines up 2–3 candidate voices; Grant listens (browser test
      widget — no phone number needed yet) and picks
- [ ] Final greeting script approved (name, AI disclosure, tone)

## Stage 3 — Testing (before touching the ranch number)

- [x] Simulation gauntlet PASSED 7/7 (2026-12-17, agent version
      agtvrsn_3301ma2knb7xebyakedmwafjegxt): pricing + three programs,
      address refusal, payment deflection, waitlist signup, message taking,
      customer privacy (never confirm/deny a name), fake owner blocked from
      ask_rusty. Fixes the sims surfaced: webhook tools switched to
      tool_error_handling_mode "passthrough" (ElevenLabs was hiding error
      bodies, so Taylor never heard recovery guidance); privacy rule
      hardened; full first+last names required on every save (server-side
      nudge, admin 32ec75b); Grant's message SMS reworded for flow. All sim
      test data cleaned from production.
- [ ] Live phone tests on a temporary/test number or the browser widget:
  - [ ] Transfer to Grant — whisper heard, call connects
  - [ ] Transfer while Grant doesn't answer — confirm the agent resumes and
        takes a message (THE undocumented case; design fallback if not)
  - [ ] Message arrives in portal + SMS to Grant

## Stage 4 — Go live

- [ ] Grant imports (719) 258-1777 in the ElevenLabs dashboard
      (Channels → Telephony → Import number → From Twilio, using the
      Twilio API key from Stage 0)
- [ ] Claude assigns the receptionist agent to the number via MCP
- [ ] **Immediately verify SMS**: compare the number's Messaging
      Configuration against the Stage 0 screenshot; text the ranch number
      and confirm Rusty still replies
- [ ] Grant live-tests: call from an unknown phone; call again and ask for
      a transfer — cell rings with whisper
- [ ] Text Rusty "who called today?" — test calls show in call_log
- [ ] Watch the first few days: call_log + messages

## Rollback (one setting each)

- **Voice**: Twilio console → (719) 258-1777 → Voice Configuration → restore
  the forward-to-cell setup from the Stage 0 screenshot (or remove the number
  from ElevenLabs).
- **SMS** (should never change): restore Messaging webhook from the Stage 0
  screenshot.

## Cost expectations

ElevenLabs Agents ~$0.08–0.15/min all-in at this volume; Twilio inbound-call
charges continue as today. A few dollars a month.
