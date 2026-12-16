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
 * Read-only plus message-taking by design: no tool here can change an order.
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
