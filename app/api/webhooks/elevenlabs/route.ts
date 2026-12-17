export const dynamic = 'force-dynamic';
export const maxDuration = 60;
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import {
  findCustomerByPhone,
  normalizePhone,
  runAgentTurn,
  upcomingAvailabilityLines,
  WAITLIST_LINE,
} from '@/lib/agent-core';
import { sendAdminSms } from '@/lib/sms';
import { createCustomer, textCustomer } from '@/lib/agent-ops';
import { getConfig, getPricePerLb, getDepositAmount, getCardSurchargePct } from '@/lib/config';

const PORTAL_URL = process.env.PORTAL_URL || 'https://www.legacylandandcattleco.com';

/** Signup alerts go to Grant by email, like the website's forms — not by text. */
async function emailGrant(subject: string, items: string[]): Promise<void> {
  try {
    const resendKey = process.env.RESEND_API_KEY;
    if (!resendKey || resendKey === 're_placeholder_set_in_vercel') return;
    const { Resend } = await import('resend');
    await new Resend(resendKey).emails.send({
      from: 'Legacy Land & Cattle <orders@legacylandandcattleco.com>',
      to: 'grant@legacylandandcattleco.com',
      subject,
      html: `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`,
    });
  } catch (err) {
    console.error('Grant alert email failed:', err);
  }
}

/** Grant wants full names on everything Taylor saves. */
function needsLastName(name: string): NextResponse | null {
  if (/\s/.test(name.trim())) return null;
  return NextResponse.json(
    {
      error: `Grant needs a full name — ask for their last name too. If they genuinely won't give one, call the tool again with "${name} (no last name given)".`,
    },
    { status: 400 }
  );
}

const HANGING_RANGE: Record<string, [number, number]> = {
  whole: [650, 775],
  half: [325, 390],
  quarter: [163, 195],
};
// Take-home boxed beef; quarter is Grant's House Cut number (half of it ground).
const BOXED_RANGE: Record<string, [number, number]> = {
  whole: [325, 390],
  half: [165, 195],
  quarter: [80, 90],
};
const PROGRAM_LABEL: Record<string, string> = {
  grass_fed: 'grass-finished',
  grain_finished: 'grain-finished',
  wagyu: 'Wagyu',
};

/** Live rates from the same config table the checkout charges from. */
async function pricingLines(): Promise<{ lines: string[]; surcharge: string }> {
  const config = await getConfig();
  const lines: string[] = [];
  for (const program of ['grass_fed', 'grain_finished', 'wagyu']) {
    for (const size of ['whole', 'half', 'quarter']) {
      const perLb = getPricePerLb(config, size, program);
      const deposit = getDepositAmount(config, size, false, program);
      const [lo, hi] = HANGING_RANGE[size];
      const [boxLo, boxHi] = BOXED_RANGE[size];
      const to50 = (n: number) => Math.round(n / 50) * 50;
      lines.push(
        `${PROGRAM_LABEL[program]} ${size}: $${perLb.toFixed(2)}/lb hanging weight, deposit $${deposit}, ` +
          `typical total $${to50(lo * perLb)}–$${to50(hi * perLb)}, take-home ${boxLo}–${boxHi} lbs boxed`
      );
    }
  }
  return {
    lines,
    surcharge: `${getCardSurchargePct(config)}% surcharge on card payments; cash or check avoids it.`,
  };
}

/**
 * Tool webhook for Taylor, the ElevenLabs voice receptionist on the ranch
 * number. One route, dispatched by ?tool=. She shares Rusty's brain: the same
 * caller lookup the SMS thread uses, the same availability lines, and her
 * messages land in the same agent_messages store Rusty replays — so "any
 * calls today?" texted to Rusty knows what Taylor took.
 *
 * By design no tool here can change an order. The only writes are the two a
 * stranger could do on the website anyway: leave a message, join the waitlist.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.ELEVENLABS_TOOL_SECRET;
  if (!secret || req.headers.get('x-el-secret') !== secret) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const tool = req.nextUrl.searchParams.get('tool');
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    // Empty body is fine for availability.
  }

  try {
    switch (tool) {
      case 'lookup_caller': {
        const digits = normalizePhone(String(body.phone || ''));
        if (digits.length !== 10) {
          return NextResponse.json({
            status: 'unknown',
            note: 'No usable caller number. If taking a message, ask for their name and a callback number.',
          });
        }

        // The boss calling his own line. Taylor switches to owner mode and
        // gets the ask_rusty bridge — the same admin brain as text and /ask.
        const adminCell = normalizePhone(process.env.ADMIN_SMS_TO);
        if (adminCell && digits === adminCell) {
          return NextResponse.json({
            status: 'owner',
            name: 'Grant',
            note: 'This is Grant, the owner, calling from his own cell. Switch to owner mode: no sales talk, use ask_rusty for anything about the business.',
          });
        }

        const { customer, facts, banned } = await findCustomerByPhone(digits);
        if (customer && facts) {
          return NextResponse.json({ status: 'customer', name: customer.name, banned, facts });
        }
        if (customer && !facts) {
          return NextResponse.json({
            status: 'prospect',
            name: customer.name,
            note: 'Grant already invited them but they have not ordered yet. They have a personal start link — offer to re-send it by text or email (send_start_link). Ordering happens on that link or the website, never by phone itself.',
          });
        }
        if (banned) {
          return NextResponse.json({
            status: 'unknown',
            no_sales: true,
            note: 'Do not offer availability or the waitlist to this caller. If they ask about ordering, say Grant handles new orders personally and offer to take a message.',
          });
        }

        const supabase = getSupabaseAdmin();
        const { data: waitlisted } = await supabase
          .from('waitlist')
          .select('customer_name, phone, animal_type, size_preference')
          .eq('status', 'waiting')
          .not('phone', 'is', null);
        const hit = (waitlisted || []).find((w) => normalizePhone(w.phone) === digits);
        if (hit) {
          const type = hit.animal_type === 'any' ? 'any type' : String(hit.animal_type || '').replace('_', '-');
          const size = hit.size_preference === 'any' ? 'any size' : hit.size_preference;
          return NextResponse.json({
            status: 'waitlist',
            name: hit.customer_name,
            signed_up_for: `${type}, ${size}`,
          });
        }

        return NextResponse.json({ status: 'unknown' });
      }

      case 'availability': {
        const [lines, pricing] = await Promise.all([upcomingAvailabilityLines(), pricingLines()]);
        return NextResponse.json(
          lines.length
            ? {
                available: lines,
                pricing: pricing.lines,
                payments: pricing.surcharge,
                note: 'A date is open — offer to text or email their personal start link (send_start_link), or they can reserve on the website legacylandandcattleco.com. Never by phone itself.',
              }
            : {
                available: [],
                pricing: pricing.lines,
                payments: pricing.surcharge,
                note: `Nothing on the calendar right now — offer to put them on the waitlist yourself (join_waitlist). ${WAITLIST_LINE}`,
              }
        );
      }

      case 'join_waitlist': {
        // Same write the website's waitlist form does, driven by voice.
        // Phone comes from the platform-stamped caller id; email is optional
        // (schema requires one, so phone-only callers get a placeholder that
        // Grant's waitlist tools recognize as "reach them by phone").
        const name = String(body.caller_name || '').trim().slice(0, 120);
        const digits = normalizePhone(String(body.phone || ''));
        const rawEmail = String(body.email || '').trim().toLowerCase().slice(0, 200);
        const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
        if (!name) {
          return NextResponse.json({ error: 'caller_name is required.' }, { status: 400 });
        }
        const lastNameNudge = needsLastName(name);
        if (lastNameNudge) return lastNameNudge;
        if (digits.length !== 10 && !email) {
          return NextResponse.json(
            { error: 'No usable caller number on this call — ask for an email address (read it back to confirm) so we can reach them.' },
            { status: 400 }
          );
        }

        const ANIMAL_TYPES = ['grass_fed', 'grain_finished', 'wagyu', 'any'];
        const SIZES = ['whole', 'half', 'quarter', 'any'];
        const animalType = ANIMAL_TYPES.includes(String(body.animal_type)) ? String(body.animal_type) : 'any';
        const size = SIZES.includes(String(body.size_preference)) ? String(body.size_preference) : 'any';

        const supabase = getSupabaseAdmin();

        // Banned signups are quietly dropped, exactly like the website form:
        // the caller hears a normal confirmation, nothing is stored.
        const { data: bannedCustomers } = await supabase
          .from('customers')
          .select('email, phone')
          .not('banned_at', 'is', null);
        const isBanned = (bannedCustomers || []).some((c) => {
          const cEmail = String(c.email || '').toLowerCase().trim();
          const cDigits = normalizePhone(c.phone);
          return (email && cEmail === email) || (digits.length === 10 && cDigits === digits);
        });
        if (isBanned) {
          return NextResponse.json({ ok: true, note: `${name} is on the waitlist.` });
        }

        // Already waiting? Tell Taylor so she can say so instead of double-adding.
        const { data: waiting } = await supabase
          .from('waitlist')
          .select('customer_name, email, phone, animal_type, size_preference')
          .eq('status', 'waiting');
        const dupe = (waiting || []).find(
          (w) =>
            (digits.length === 10 && normalizePhone(w.phone) === digits) ||
            (email && String(w.email || '').toLowerCase() === email)
        );
        if (dupe) {
          const type = dupe.animal_type === 'any' ? 'any type' : String(dupe.animal_type || '').replace('_', '-');
          return NextResponse.json({
            ok: true,
            already_on_list: true,
            note: `${dupe.customer_name} is already on the waitlist for ${type}, ${dupe.size_preference}. If they want different beef, tell them Grant will sort it out and take a message.`,
          });
        }

        const referral = String(body.referral_source || '').trim().slice(0, 200);
        const prettyPhone =
          digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : null;
        const { error: insertError } = await supabase.from('waitlist').insert({
          customer_name: name,
          email: email || `caller-${digits}@phone.legacylandandcattleco.com`,
          phone: prettyPhone,
          animal_type: animalType,
          size_preference: size,
          status: 'waiting',
          referral_source: referral || null,
        });
        if (insertError) {
          console.error('Taylor join_waitlist insert error:', insertError);
          return NextResponse.json(
            { error: 'Could not save the signup. Apologize and offer to take a message instead.' },
            { status: 500 }
          );
        }

        const wants = `${animalType === 'any' ? 'any type' : animalType.replace('_', '-')}, ${size}`;
        await emailGrant(`Waitlist (by phone): ${name} — ${wants}`, [
          `<strong>Name:</strong> ${name}`,
          `<strong>Phone:</strong> ${prettyPhone || 'not captured'}`,
          `<strong>Email:</strong> ${email || 'none — reach them by phone'}`,
          `<strong>Wants:</strong> ${wants}`,
          `<strong>How they found us:</strong> ${referral || 'not asked'}`,
          `<strong>Taken by:</strong> Taylor, on a call`,
        ]);
        return NextResponse.json({
          ok: true,
          note: `${name} is on the waitlist for ${wants}. They'll hear from us as soon as a butcher date opens up.`,
        });
      }

      case 'send_start_link': {
        // Taylor's fast pass: create (or find) the caller's customer record and
        // send their personal /start link — reservation, buyer's agreement, and
        // deposit all happen there, pre-filled. Same self-service the website
        // offers, so no approval gate; Grant gets the email alert.
        const name = String(body.caller_name || '').trim().slice(0, 120);
        const digits = normalizePhone(String(body.phone || ''));
        const delivery = String(body.delivery || '').toLowerCase() === 'email' ? 'email' : 'text';
        const rawEmail = String(body.email || '').trim().toLowerCase().slice(0, 200);
        const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
        const referral = String(body.referral_source || '').trim().slice(0, 200);
        if (!name) {
          return NextResponse.json({ error: 'caller_name is required.' }, { status: 400 });
        }
        const lastNameNudge = needsLastName(name);
        if (lastNameNudge) return lastNameNudge;
        if (digits.length !== 10) {
          return NextResponse.json(
            { error: 'No usable caller number on this call, so the fast-pass link cannot be set up. Take a message for Grant instead.' },
            { status: 400 }
          );
        }
        if (delivery === 'email' && !email) {
          return NextResponse.json(
            { error: 'They chose email but no valid email address was given — ask for it and read it back to confirm the spelling.' },
            { status: 400 }
          );
        }

        const { customer, facts, banned } = await findCustomerByPhone(digits);
        if (banned) {
          return NextResponse.json(
            { error: 'Grant handles new orders for this caller personally — do not send a link. Offer to take a message.' },
            { status: 403 }
          );
        }
        if (customer && facts) {
          // Returning customer: their fast pass is a signed-in reorder link.
          // One tap and they land on "Same as last time" — info saved, just
          // the buyer's agreement and the deposit left. The signed link only
          // ever goes to the phone that called (= the number on file) or the
          // email on file, never an address the caller dictates.
          const supabaseAdmin = getSupabaseAdmin();
          const { data: latest } = await supabaseAdmin
            .from('sessions')
            .select('id, access_token, access_token_expires_at')
            .eq('customer_id', customer.id)
            .neq('status', 'cancelled')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (!latest) {
            return NextResponse.json(
              { error: 'Could not find their order record. Take a message for Grant instead.' },
              { status: 500 }
            );
          }
          if (referral) {
            await supabaseAdmin.from('customers').update({ referral_source: referral }).eq('id', customer.id);
          }

          const { ensureAccessToken } = await import('@/lib/access-token');
          const token = await ensureAccessToken(latest.id, latest, 30);
          const reorderLink = `${PORTAL_URL}/api/token/${token}?to=reorder`;
          const firstName = (customer.name || name).split(' ')[0];

          let failure = '';
          if (delivery === 'email') {
            const onFile = String(customer.email || '');
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(onFile) || onFile.endsWith('@invite.legacylandandcattleco.com')) {
              return NextResponse.json(
                { error: 'No real email on file for them — send the link by text instead.' },
                { status: 400 }
              );
            }
            const { sendCustomerEmail } = await import('@/lib/agent-ops');
            const sent = await sendCustomerEmail({
              to: onFile,
              subject: 'Your reorder link — Legacy Land & Cattle',
              message: `Hi ${firstName},\n\nGreat talking with you! Here's your personal reorder link — you're already signed in, and your info is saved from last time:\n\n${reorderLink}\n\nTap "Same as last time" (or pick something different), sign the buyer's agreement, and put down your deposit — that's it.\n\nTalk soon,\nTaylor at Legacy Land & Cattle\n(719) 258-1777`,
            });
            if ((sent as { error?: string }).error) failure = String((sent as { error?: string }).error);
          } else {
            const sent = await textCustomer({
              phone: digits,
              message: `Hi ${firstName}, it's Taylor with Legacy Land & Cattle — great talking with you! Here's your personal reorder link (you're already signed in, info saved from last time): ${reorderLink}\nTap "Same as last time" or pick something different, sign the agreement, and put down the deposit — that's it. Questions? Just reply here.`,
            });
            if ((sent as { error?: string }).error) failure = String((sent as { error?: string }).error);
          }
          if (failure) {
            console.error('Taylor reorder link delivery failed:', failure);
            return NextResponse.json(
              { error: `The ${delivery} did not go through. Apologize, and either try the other delivery method or take a message for Grant.` },
              { status: 500 }
            );
          }

          await emailGrant(`Reorder link sent (by phone): ${customer.name}`, [
            `<strong>Customer:</strong> ${customer.name}`,
            `<strong>Phone:</strong> (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
            `<strong>Link sent by:</strong> ${delivery}${delivery === 'email' ? ` to ${customer.email}` : ''}`,
            `<strong>Taken by:</strong> Taylor, on a call`,
          ]);
          return NextResponse.json({
            ok: true,
            returning_customer: true,
            sent_by: delivery,
            note: `Reorder link sent by ${delivery}${delivery === 'email' ? ' to the email we have on file' : ''}. They're already signed in on it — walk them through it: tap "Same as last time" to repeat their last order (or choose something different), sign the buyer's agreement, and pay the deposit. Their name, address, and phone are all saved.`,
          });
        }

        let customerId: string;
        const supabase = getSupabaseAdmin();
        if (customer) {
          // Existing prospect — reuse their record and link.
          customerId = customer.id;
          if (referral) {
            await supabase.from('customers').update({ referral_source: referral }).eq('id', customerId);
          }
          if (email) {
            // A real email beats the invite placeholder.
            const { data: row } = await supabase.from('customers').select('email').eq('id', customerId).single();
            if (String(row?.email || '').endsWith('@invite.legacylandandcattleco.com')) {
              await supabase.from('customers').update({ email }).eq('id', customerId);
            }
          }
        } else {
          const created = await createCustomer({
            name,
            phone: digits,
            email: email || undefined,
            send_invite: false,
            referral_source: referral || undefined,
          });
          if (!created || typeof created !== 'object' || !('customer_id' in created)) {
            const msg = (created as { error?: string })?.error || 'unknown error';
            console.error('Taylor send_start_link create failed:', msg);
            return NextResponse.json(
              { error: 'Could not set up their record. Apologize and take a message for Grant instead.' },
              { status: 500 }
            );
          }
          customerId = String((created as { customer_id: string }).customer_id);
        }

        const link = `${PORTAL_URL}/start/${customerId}`;
        const firstName = name.split(' ')[0];
        let sendError = '';
        if (delivery === 'text') {
          const sent = await textCustomer({
            phone: digits,
            message: `Hi ${firstName}, it's Taylor with Legacy Land & Cattle — great talking with you! Here's your personal reservation link (your info is already filled in): ${link}\nYou'll pick your beef, sign the buyer's agreement, and put down the deposit right there. Questions? Just reply here.`,
          });
          if ((sent as { error?: string }).error) sendError = String((sent as { error?: string }).error);
        } else {
          const { sendCustomerEmail } = await import('@/lib/agent-ops');
          const sent = await sendCustomerEmail({
            to: email,
            subject: 'Your personal reservation link — Legacy Land & Cattle',
            message: `Hi ${firstName},\n\nGreat talking with you! Here's your personal reservation link — your info is already filled in:\n\n${link}\n\nYou'll pick your beef, sign the buyer's agreement, and put down your deposit right there. After that, we'll email you when it's time to build your cut sheet, and again with your final balance once hanging weight comes in.\n\nTalk soon,\nTaylor at Legacy Land & Cattle\n(719) 258-1777`,
          });
          if ((sent as { error?: string }).error) sendError = String((sent as { error?: string }).error);
        }
        if (sendError) {
          console.error('Taylor send_start_link delivery failed:', sendError);
          return NextResponse.json(
            { error: `The ${delivery} did not go through. Apologize, and either try the other delivery method or take a message for Grant.` },
            { status: 500 }
          );
        }

        await emailGrant(`Fast pass sent (by phone): ${name}`, [
          `<strong>Name:</strong> ${name}`,
          `<strong>Phone:</strong> (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
          `<strong>Email:</strong> ${email || 'not given'}`,
          `<strong>Link sent by:</strong> ${delivery}`,
          `<strong>How they found us:</strong> ${referral || 'not asked'}`,
          `<strong>Start link:</strong> ${link}`,
          `<strong>Taken by:</strong> Taylor, on a call`,
        ]);
        return NextResponse.json({
          ok: true,
          sent_by: delivery,
          note: `Link sent by ${delivery}. Walk them through what happens next: open the link, pick their beef and butcher date, sign the buyer's agreement electronically, and pay the deposit (card online, or choose cash/check and instructions are emailed). After the deposit, halves and wholes get an email to build their custom cut sheet online; quarters are the ranch's house selection. Once the butcher weighs in they get the final balance by email, and when the beef is ready they schedule pickup at the ranch.`,
        });
      }

      case 'take_message': {
        const name = String(body.caller_name || '').trim().slice(0, 120);
        const phone = String(body.phone || '').trim().slice(0, 40);
        const reason = String(body.reason || '').trim().slice(0, 1000);
        if (!name || !reason) {
          return NextResponse.json(
            { error: 'caller_name and reason are both required to take a message.' },
            { status: 400 }
          );
        }
        const lastNameNudge = needsLastName(name);
        if (lastNameNudge) return lastNameNudge;
        const digits = normalizePhone(phone);

        // A user/assistant pair, matching the voice-transcript webhook's shape,
        // so the back-office thread Rusty replays keeps alternating roles.
        const supabase = getSupabaseAdmin();
        const now = Date.now();
        const { error } = await supabase.from('agent_messages').insert([
          {
            channel: 'voice',
            counterparty: digits || null,
            role: 'user',
            content: [
              {
                type: 'text',
                text: `📞 Phone message taken by Taylor from ${name}${phone ? `, ${phone}` : ''}: ${reason}`,
              },
            ],
            created_at: new Date(now).toISOString(),
          },
          {
            channel: 'voice',
            counterparty: digits || null,
            role: 'assistant',
            content: [{ type: 'text', text: 'Message logged for Grant.' }],
            created_at: new Date(now + 1000).toISOString(),
          },
        ]);
        if (error) {
          console.error('Taylor take_message insert error:', error);
          return NextResponse.json({ error: 'Could not save the message. Apologize and give the caller Grant\'s number: (719) 258-1777.' }, { status: 500 });
        }

        await sendAdminSms(`📞 Message from ${name}${phone ? `, ${phone}` : ''}:\n${reason}\n— Taylor`);
        return NextResponse.json({ ok: true, note: 'Message saved and texted to Grant.' });
      }

      case 'ask_rusty': {
        // Owner-only: the full admin brain, exactly like Grant's texts and
        // the /ask tab. The phone parameter is bound to the caller's real
        // number by ElevenLabs (system__caller_id), so the model cannot
        // invoke this for anyone else — and we verify it again here.
        const digits = normalizePhone(String(body.phone || ''));
        const adminCell = normalizePhone(process.env.ADMIN_SMS_TO);
        if (!adminCell || digits !== adminCell) {
          return NextResponse.json(
            { error: 'This tool is for the owner only. Offer to take a message instead.' },
            { status: 403 }
          );
        }
        const request = String(body.request || '').trim().slice(0, 2000);
        if (!request) {
          return NextResponse.json({ error: 'No request given.' }, { status: 400 });
        }
        try {
          const r = await runAgentTurn('voice', request);
          let reply = r.reply || 'Done.';
          if (r.pending) {
            reply +=
              ' That change is queued and needs approval — tell Grant to reply YES to the text he just got, or use the admin.';
          }
          return NextResponse.json({ reply });
        } catch (err) {
          console.error('Taylor ask_rusty turn failed:', err);
          return NextResponse.json(
            { error: 'Rusty hit a snag on that one. Tell Grant to try again in a minute.' },
            { status: 500 }
          );
        }
      }

      default:
        return NextResponse.json({ error: 'unknown tool' }, { status: 400 });
    }
  } catch (err) {
    console.error('Receptionist tool error:', err);
    return NextResponse.json({ error: 'internal error' }, { status: 500 });
  }
}
