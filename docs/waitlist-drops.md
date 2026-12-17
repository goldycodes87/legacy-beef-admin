# Waitlist Drops — quiet launch, waves, 48-hour first access

Built 2026-12-17 (admin ff90ef3, portal 46f0836 + f01b6db). Nobody on the
waitlist is EVER notified automatically — notifying is its own step, and Grant
approves the exact roster by name every time.

## The flow

1. **Create the date quietly.** `create_butcher_date` with `quiet: true`
   (Rusty proposes it; Grant's YES creates it). A quiet date exists and books
   normally, but is invisible on the homepage, `/api/slots`, `/api/inventory`,
   and the agents' public availability. Only visitors carrying the
   `llc_fastpass` cookie — set by `/start/<id>` links and signed-in token
   links — see it in the funnel.
2. **Preview the wave.** `preview_waitlist_wave` (read, free): the matching
   waitlist (program matches or "any", banned screened out), oldest first,
   with a suggested wave sized to **exactly the remaining capacity**
   (whole = 1 unit, half = .5, quarter = .25, "any" counted as .25). Rusty
   shows Grant the names; he adds/drops people conversationally.
3. **Send the wave.** `notify_waitlist` (approval-gated) with the approved
   `entry_ids`. Per entry: creates/reuses a customer record (so SMS replies
   land in Rusty's prospect mode), sends the approved **waitlist-drop**
   invitation — text to their phone + branded email when we have a real
   address (`waitlistDrop` template in both email-content mirrors; design in
   `waitlist-drop-email-mockup.html`) — and stamps the entry
   `notified` / `expires_at = +48h` (deadline shown in Mountain time).
   Grant gets a summary email per drop. Skips with reasons: already
   notified, wrong program, banned, already a customer (reorder instead),
   no contact info.
4. **Next wave or go public.** After 48 hours: `preview_waitlist_wave` again
   for the stragglers' replacements, or `publish_butcher_date`
   (approval-gated) to end the quiet launch — the homepage flips to RESERVE.

Taylor needs nothing new: Grant drives all of this by voice through
`ask_rusty` (owner mode). Taylor's public `availability` tool never sees
quiet dates.

## Design decisions (Grant, 2026-12-17)

- Quiet launch (not just a messaging head start) — option B.
- 48-hour window, waves sized to exactly capacity, oldest signups first.
- Fast-pass start links in the invitation; the button IS the yes.
- Personalized email + SMS (copy approved from the MKC-style mockup).
- People not in a wave are never told a round happened; people who ignore
  an invitation stay on the list.

## Known edges

- The 48-hour window is social, not enforced: nothing auto-publishes or
  auto-expires. Grant publishes when he's ready (Rusty reminds in the tool
  notes). An invited person can still book on hour 49 if the date has room.
- A waitlist entry that's already a customer gets skipped — send them a
  reorder link instead (Taylor/Rusty have that flow).
- Conversion isn't auto-marked yet: when someone books, their waitlist row
  stays `notified`. Grant/Rusty can mark it via update_waitlist. Candidate
  follow-up: /api/book marks matching entries converted.
