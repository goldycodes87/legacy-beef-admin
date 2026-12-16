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

- [ ] `app/api/elevenlabs/receptionist/route.ts` in admin, secret-header
      verified: `lookup_caller`, `availability`, `take_message` (stores to
      agent_messages channel `voice`, texts Grant via sendAdminSms)
- [ ] Create the receptionist agent via the ElevenLabs MCP: system prompt
      with the hard rules (address only to scheduled pickups, no other
      customers, no payments, banned = polite no-sales), AI-disclosure
      greeting, webhook tools attached
- [ ] Configure `transfer_to_number`: `twilio_warm_conference_transfer` to
      Grant's cell with whispered summary + caller hold message, scoped to
      the agreed hours
- [ ] Messages visible in the portal
- [ ] `npm run build` green, deployed, Vercel READY

## Stage 2 — Voice + greeting pick (Grant + Claude, ~15 min)

- [ ] Claude lines up 2–3 candidate voices; Grant listens (browser test
      widget — no phone number needed yet) and picks
- [ ] Final greeting script approved (name, AI disclosure, tone)

## Stage 3 — Testing (before touching the ranch number)

- [ ] Claude writes the scenarios as ElevenLabs simulation tests and runs
      them: unknown caller pricing + waitlist offer, address refusal,
      booking/payment deflection, own-order facts only, banned handling,
      message-taking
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
