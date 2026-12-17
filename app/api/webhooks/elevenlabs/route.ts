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
            note: 'Grant already invited them but they have not ordered yet. Ordering happens on the website: legacylandandcattleco.com — never by phone.',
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
        const lines = await upcomingAvailabilityLines();
        return NextResponse.json(
          lines.length
            ? { available: lines, note: 'Reserving happens on the website legacylandandcattleco.com, never by phone.' }
            : { available: [], note: `Nothing on the calendar right now — ${WAITLIST_LINE}` }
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

        const prettyPhone =
          digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : null;
        const { error: insertError } = await supabase.from('waitlist').insert({
          customer_name: name,
          email: email || `caller-${digits}@phone.legacylandandcattleco.com`,
          phone: prettyPhone,
          animal_type: animalType,
          size_preference: size,
          status: 'waiting',
        });
        if (insertError) {
          console.error('Taylor join_waitlist insert error:', insertError);
          return NextResponse.json(
            { error: 'Could not save the signup. Apologize and offer to take a message instead.' },
            { status: 500 }
          );
        }

        const wants = `${animalType === 'any' ? 'any type' : animalType.replace('_', '-')}, ${size}`;
        await sendAdminSms(
          `🐂 Taylor waitlisted ${name}${prettyPhone ? ` ${prettyPhone}` : ''} — ${wants}${email ? ` (${email})` : ' (no email, phone only)'}`
        );
        return NextResponse.json({
          ok: true,
          note: `${name} is on the waitlist for ${wants}. They'll hear from us as soon as a butcher date opens up.`,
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
                text: `📞 Phone message taken by Taylor — ${name}${phone ? ` (${phone})` : ''}: ${reason}`,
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

        await sendAdminSms(`📞 Taylor took a message — ${name}${phone ? ` ${phone}` : ''}: ${reason}`);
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
