# Rusty Voice Receptionist — Build Plan

Decision (2026-12-03): build on **Vapi**, Option B — Grant's cell rings first,
Rusty answers the overflow. This doc is the outline to execute when Grant has time.

## Goal

The ranch number (719) 258-1777 currently just forwards to Grant's cell. After
this build, a call Grant can't take gets answered by Rusty, who can:

1. Greet with an AI disclosure and recognize the caller by phone number
2. Answer basics: butcher dates, pricing, halves/quarters, waitlist, order
   status for the caller's own orders
3. Warm-transfer back to Grant when it matters, with a whispered intro
   ("Chanel Manley, asking about her pickup time") before connecting
4. Take a message — name, number, reason — saved to the portal and texted to
   Grant immediately

## Call flow

```
Inbound call → Twilio voice webhook (ours)
  → Dial Grant's cell, timeout ~20s
      → Grant answers: normal call, nothing changes
      → No answer / busy / after hours: hand the call to the Vapi assistant
          → identify caller (customer / waitlist / unknown)
          → answer questions from live data
          → transfer-to-Grant tool (warm, with whisper) OR take_message tool
```

SMS is untouched — only the number's **voice** webhook changes. If Vapi is ever
unreachable, the fallback is today's behavior: plain forward to Grant's cell.

## What exists already (reuse, don't rebuild)

- **Vapi account + admin voice line**: assistant with ask_rusty tool,
  `x-vapi-secret` header auth, `VAPI_SERVER_SECRET` env on admin. Still
  untested by Grant — testing it is Phase 0 and validates the whole platform.
- **Customer brain** (`lib/agent-core.ts`): `findCustomerByPhone` fact
  injection, prospect mode with live availability, waitlist line, banned
  handling. The receptionist prompt borrows all of its rules.
- **Twilio raw-REST plumbing** (`lib/sms.ts`), `call_log` tool, and the
  signature-verified webhook patterns.

## Build phases

**Phase 0 — Validate the platform (Grant, 10 minutes)**
Call the existing admin Vapi line. Confirms webhook auth, voice quality, and
latency before anything customer-facing is built.

**Phase 1 — Customer assistant in Vapi**
New assistant, separate from the admin line. System prompt scoped like the
customer SMS brain: own-order facts only, availability/waitlist, hard rules
(below). Pick a voice Grant likes; opening line includes the AI disclosure.

**Phase 2 — Tools endpoint in admin**
`app/api/vapi/receptionist/route.ts`, secured with the same `x-vapi-secret`
pattern. Tools:
- `lookup_caller(phone)` → the same facts block texts get (customer orders,
  balance via summarizeReservation, pickup; or waitlist signup; or unknown)
- `availability()` → reuses `upcomingAvailabilityLines` / waitlist line
- `take_message(name, phone, reason)` → stores the message (agent_messages,
  channel `voice`), texts Grant a summary via `sendAdminSms`
- Transfer uses Vapi's native transfer-call with announcement to
  `ADMIN_SMS_TO` — no custom code, just assistant config.

**Phase 3 — Twilio routing (ring-Grant-first)**
New voice webhook in admin (signature-verified): TwiML `<Dial>` to Grant's
cell with ~20s timeout; on no-answer/busy, hand off to the Vapi assistant
(SIP or number handoff — pick whichever Vapi's current docs recommend for
bring-your-own-Twilio). Optional: after-hours window goes straight to Rusty.
Point the ranch number's voice URL at it. **Rollback is one setting**: point
the voice URL back at the old forward.

**Phase 4 — Visibility**
- Messages show in the portal (Notifications or a small Messages view)
- `call_log` keeps working as is (it reads Twilio directly); add a note so
  Rusty-on-text can also read voice messages taken by Rusty-on-phone
- Grant gets one SMS per handled call: who, what they wanted, message/transfer

**Phase 5 — Test before pointing the real number**
Test with the free Vapi number first: unknown caller, existing customer,
waitlist caller, banned caller, transfer-accepted, transfer-unanswered,
message-taking. Only then flip the ranch number's voice webhook.

## Hard rules (carry over from SMS)

- Read-only + message-taking. No bookings, reschedules, or payments by voice —
  "I'll have Grant confirm that" + message. Grant's approval gate stays intact.
- Street address only to customers with a scheduled pickup. Never public.
- Never discuss other customers or internal numbers.
- Banned: polite, no sales, "Grant handles new orders personally."
- AI disclosure up front; offer transfer to a human freely.

## Costs

Vapi ~$0.05/min base + model/voice, realistically $0.10–0.20/min. At ranch
volume: a few dollars a month. Twilio voice forwarding costs stay as today.

## Open decisions for Grant

1. Ring-first timeout (15s? 20s?) and whether after-hours skips his cell
2. Voice choice (pick during Phase 1 by listening to a few)
3. Should unknown callers be offered the waitlist by voice? (SMS stays silent
   to unknowns; voice is different — they called us)
4. Whether a missed-but-messaged call should also auto-text the caller a
   follow-up ("Here's the website link") — easy add, but outbound SMS to a
   new number needs their verbal OK for compliance
