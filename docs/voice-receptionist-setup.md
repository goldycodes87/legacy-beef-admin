# Voice Receptionist — Rollout Checklist

Companion to [voice-receptionist-plan.md](voice-receptionist-plan.md).
Check items off as they're done. Stages 1 and 3 are mostly Claude's work;
Stage 0 and the voice/test calls are Grant's.

**Decided:** Vapi, AI answers every call, warm-transfer to Grant with whisper,
messages saved + texted, unknown callers offered the waitlist, read-only
(no bookings/payments by voice), no auto-text follow-up for now.

---

## Stage 0 — Grant's prerequisites (~20 min, before any build)

- [ ] **Test-call the existing admin Vapi line** (the one configured in
      September with the ask_rusty tool). This validates webhook auth, voice
      quality, and latency on the whole platform. If it's broken, we fix that
      first — it uses the same plumbing the receptionist will.
- [ ] **Pick the persona**: Rusty answers the phone, or a female receptionist
      with the same memory (needs a name — she'd introduce herself as part of
      the team: "Rusty handles the texts, I answer the phones").
- [ ] **Vapi billing**: log into vapi.ai → add a payment method if the account
      is still on free credits. Production calls stop dead when credits run out.
- [ ] **Create a Vapi API key** (vapi.ai → settings/API keys) and add it to the
      legacy-beef-admin Vercel project as `VAPI_API_KEY` (all environments).
      With this, Claude can create the assistant, tools, voices, and number
      wiring through Vapi's API instead of walking you through dashboard clicks.
- [ ] **Screenshot the ranch number's current Voice Configuration** in the
      Twilio console (Phone Numbers → (719) 258-1777 → Voice). That's the
      rollback target — today it forwards to your cell.
- [ ] **Decide transfer hours**: should the assistant try your cell anytime,
      or only during set hours (and take a message outside them)?

When these are checked, tell Claude "Stage 0 done" and the build starts.

---

## Stage 1 — Build (Claude, ~half a day)

- [ ] `app/api/vapi/receptionist/route.ts` in admin, secured with the
      `x-vapi-secret` header (same pattern as the admin line):
  - [ ] `lookup_caller` — same facts customers get by text (own orders,
        balance via summarizeReservation, pickup), waitlist match, or unknown;
        banned handling carried over
  - [ ] `availability` — reuses the live availability / waitlist line
  - [ ] `take_message` — stores to agent_messages (channel `voice`) + texts
        Grant via sendAdminSms
- [ ] Create the customer assistant via Vapi API: system prompt with the hard
      rules (address only to scheduled pickups, no other customers, no
      payments, banned = polite no-sales), AI-disclosure greeting, warm
      transfer to Grant's cell with whispered intro, take-message fallback
      when he doesn't pick up
- [ ] Keep it fully separate from the admin assistant (different assistant,
      different secret scope)
- [ ] Messages visible in the portal (Notifications or a small Messages view)
- [ ] `npm run build` green, deployed, Vercel READY

---

## Stage 2 — Voice pick (Grant + Claude, ~15 min)

- [ ] Claude configures 2–3 candidate voices on the test assistant
- [ ] Grant calls the free Vapi test number, hears each, picks one
- [ ] Final greeting script approved by Grant (name, disclosure, tone)

---

## Stage 3 — Test matrix on the free Vapi number (before touching the ranch number)

- [ ] Unknown caller asks prices → correct, offered the waitlist
- [ ] Unknown caller leaves a message → appears in portal + SMS arrives
- [ ] Known customer (test with a phone that's in customers — e.g. temporarily
      set a test customer's phone to the calling cell) → own order facts only
- [ ] Caller on the waitlist → greeted by name
- [ ] Asks for the ranch address without a scheduled pickup → politely refused
- [ ] Asks to talk to Grant → transfer works, whisper heard, call connects
- [ ] Transfer while Grant doesn't answer → assistant resumes, takes a message
- [ ] Tries to book/pay by phone → deflected to website/Grant, message taken
- [ ] Call shows up in Rusty's `call_log` afterward

---

## Stage 4 — Go live

- [ ] Point the ranch number's voice handling at the assistant (import the
      Twilio number into Vapi, or voice-webhook handoff — whichever current
      Vapi docs recommend; SMS webhook untouched)
- [ ] Grant makes a live test call to (719) 258-1777 from an unknown-to-the-DB
      phone
- [ ] Grant makes one more and asks for a transfer — confirm his cell rings
      with the whisper
- [ ] Text Rusty "who called today?" — confirm the test calls show
- [ ] Watch the first few days: call_log + messages + any complaints

---

## Rollback (one setting)

Twilio console → Phone Numbers → (719) 258-1777 → Voice Configuration → set it
back to the forward-to-cell setup from the Stage 0 screenshot. SMS is never
touched, so texting is unaffected either way.

## Cost expectations

Vapi ~$0.10–0.20/min all-in. At ranch volume, a few dollars a month. Twilio
inbound-call charges continue as today.
