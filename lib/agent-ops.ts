import { NextRequest } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { computeBalance } from '@/lib/money';
import { summarizeReservation } from '@/lib/reservation';

/**
 * Rusty's expanded hands: the business operations behind the wider toolset.
 *
 * Wherever the admin already has a route encoding the business rules —
 * confirming deposits, recording payments, hanging weights, moving or
 * cancelling reservations — the tool calls that route handler IN-PROCESS
 * (imported and invoked, not fetched), so emails, pushes, capacity math and
 * status transitions are exactly the ones a human tap produces. Nothing here
 * opens a new way into the app from outside: these run only inside the agent,
 * whose channels each carry their own auth, and only after Grant approves.
 */

import { POST as confirmDepositRoute } from '@/app/api/admin/sessions/[id]/confirm-deposit/route';
import { POST as recordPaymentRoute } from '@/app/api/admin/sessions/[id]/record-payment/route';
import { POST as hangingWeightRoute } from '@/app/api/admin/sessions/[id]/hanging-weight/route';
import { POST as markReadyRoute } from '@/app/api/admin/sessions/[id]/mark-ready/route';
import { POST as pickedUpRoute } from '@/app/api/admin/sessions/[id]/picked-up/route';
import { POST as markBalancePaidRoute } from '@/app/api/admin/sessions/[id]/mark-balance-paid/route';
import { POST as discountRoute } from '@/app/api/admin/sessions/[id]/discount/route';
import { POST as moveRoute } from '@/app/api/admin/sessions/[id]/move/route';
import { POST as cancelRoute } from '@/app/api/admin/sessions/[id]/cancel/route';
import { POST as sendCutSheetEmailRoute } from '@/app/api/admin/sessions/[id]/send-cut-sheet-email/route';

type Json = Record<string, unknown>;

type SessionRouteHandler = (
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) => Promise<Response>;

const SESSION_ROUTES: Record<string, SessionRouteHandler> = {
  'confirm-deposit': confirmDepositRoute as SessionRouteHandler,
  'record-payment': recordPaymentRoute as SessionRouteHandler,
  'hanging-weight': hangingWeightRoute as SessionRouteHandler,
  'mark-ready': markReadyRoute as SessionRouteHandler,
  'picked-up': pickedUpRoute as SessionRouteHandler,
  'mark-balance-paid': markBalancePaidRoute as SessionRouteHandler,
  discount: discountRoute as SessionRouteHandler,
  move: moveRoute as SessionRouteHandler,
  cancel: cancelRoute as SessionRouteHandler,
  'send-cut-sheet-email': sendCutSheetEmailRoute as SessionRouteHandler,
};

export async function callSessionRoute(
  route: keyof typeof SESSION_ROUTES,
  sessionId: string,
  body: Json = {}
): Promise<Json> {
  const handler = SESSION_ROUTES[route];
  const request = new NextRequest(`http://internal/api/admin/sessions/${sessionId}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = await handler(request, { params: Promise.resolve({ id: sessionId }) });
  const data = (await response.json().catch(() => ({}))) as Json;
  if (!response.ok) {
    return { error: (data.error as string) || `${route} failed (${response.status})` };
  }
  return data;
}

/**
 * Turns "Brenda" / "brfamily2sea@gmail.com" into one session id. Ambiguity is
 * an error listing the candidates, so the model asks Grant instead of
 * guessing which customer's money to touch.
 */
export async function resolveSession(
  customerQuery: string,
  opts: { includeDone?: boolean } = {}
): Promise<{ sessionId?: string; customer?: string; error?: string; candidates?: unknown[] }> {
  const supabase = getSupabaseAdmin();
  const q = `%${customerQuery.trim()}%`;

  // A raw UUID is already a session id.
  if (/^[0-9a-f-]{36}$/i.test(customerQuery.trim())) {
    return { sessionId: customerQuery.trim() };
  }

  const { data: customers } = await supabase
    .from('customers')
    .select('id, name, email')
    .or(`name.ilike.${q},email.ilike.${q}`)
    .limit(5);

  if (!customers || customers.length === 0) {
    return { error: `No customer matched "${customerQuery}".` };
  }

  const all: Array<{ sessionId: string; customer: string; label: string }> = [];
  for (const c of customers) {
    let query = supabase
      .from('sessions')
      .select('id, status, purchase_type, created_at, animals(name, butcher_date)')
      .eq('customer_id', c.id)
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false });
    if (!opts.includeDone) query = query.neq('status', 'picked_up');
    const { data: sessions } = await query;
    for (const s of sessions || []) {
      const animal = Array.isArray((s as any).animals) ? (s as any).animals[0] : (s as any).animals;
      all.push({
        sessionId: s.id,
        customer: c.name,
        label: `${c.name} — ${s.purchase_type} — ${animal?.name || '?'} (${s.status}) [session ${s.id}]`,
      });
    }
  }

  if (all.length === 0) return { error: `${customers[0].name} has no active reservations.` };
  if (all.length > 1) {
    return {
      error: 'More than one reservation matches — ask Grant which one, then pass its session id.',
      candidates: all.map((a) => a.label),
    };
  }
  return { sessionId: all[0].sessionId, customer: all[0].customer };
}

/** Sends a one-off branded email to a customer, from orders@. */
export async function sendCustomerEmail(input: {
  to: string;
  subject: string;
  message: string;
}): Promise<Json> {
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey || resendKey === 're_placeholder_set_in_vercel') {
    return { error: 'RESEND_API_KEY is not configured.' };
  }
  const { emailBase } = await import('@/lib/email-templates');
  const paragraphs = input.message
    .split(/\n{2,}/)
    .map(
      (p) =>
        `<p style="color:#374151;font-family:Arial,sans-serif;font-size:15px;line-height:1.7;margin:0 0 16px;">${p
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/\n/g, '<br>')}</p>`
    )
    .join('');
  const { Resend } = await import('resend');
  const resend = new Resend(resendKey);
  const { error } = await resend.emails.send({
    from: 'Legacy Land & Cattle <orders@legacylandandcattleco.com>',
    to: input.to,
    subject: input.subject,
    html: emailBase(paragraphs, input.subject),
  });
  if (error) return { error: String((error as { message?: string }).message || error) };
  return { sent: true, to: input.to, subject: input.subject };
}

/** Texts a customer from the ranch number via Twilio. */
export async function textCustomer(input: { phone: string; message: string }): Promise<Json> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) {
    return { error: 'Twilio is not configured (TWILIO_ACCOUNT_SID / AUTH_TOKEN / FROM_NUMBER).' };
  }
  const digits = input.phone.replace(/[^\d]/g, '');
  const to = digits.length === 10 ? `+1${digits}` : digits.length === 11 ? `+${digits}` : null;
  if (!to) return { error: `"${input.phone}" does not look like a US phone number.` };

  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      MessagingServiceSid: (await import('@/lib/sms')).messagingServiceSid(),
      From: from,
      To: to,
      Body: input.message.slice(0, 1600),
      StatusCallback: (await import('@/lib/sms')).statusCallbackUrl(),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    return { error: `Twilio refused the message (${res.status}): ${detail.slice(0, 200)}` };
  }
  return { sent: true, to };
}

/**
 * Turns "Brenda" / an email / a customer uuid into one customers row.
 * Same contract as resolveSession: ambiguity is an error listing candidates.
 */
export async function resolveCustomer(
  customerQuery: string
): Promise<{ id?: string; name?: string; email?: string; error?: string; candidates?: string[] }> {
  const supabase = getSupabaseAdmin();
  const trimmed = customerQuery.trim();

  if (/^[0-9a-f-]{36}$/i.test(trimmed)) {
    const { data } = await supabase
      .from('customers')
      .select('id, name, email')
      .eq('id', trimmed)
      .maybeSingle();
    if (data) return data;
    // Fall through: it might have been a session id — look up its customer.
    const { data: session } = await supabase
      .from('sessions')
      .select('customers(id, name, email)')
      .eq('id', trimmed)
      .maybeSingle();
    const c = Array.isArray((session as any)?.customers)
      ? (session as any).customers[0]
      : (session as any)?.customers;
    if (c) return c;
    return { error: `No customer matched that id.` };
  }

  const q = `%${trimmed}%`;
  const { data: customers } = await supabase
    .from('customers')
    .select('id, name, email')
    .or(`name.ilike.${q},email.ilike.${q}`)
    .limit(5);

  if (!customers || customers.length === 0) {
    return { error: `No customer matched "${customerQuery}".` };
  }
  if (customers.length > 1) {
    return {
      error: 'More than one customer matches — ask Grant which one, then pass their email or id.',
      candidates: customers.map((c) => `${c.name} <${c.email}> [${c.id}]`),
    };
  }
  return customers[0];
}

/** Updates only the contact fields Grant asked to change; reports before/after. */
export async function updateCustomerInfo(input: {
  customer: string;
  name?: string;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
}): Promise<Json> {
  const resolved = await resolveCustomer(input.customer);
  if (!resolved.id) return { error: resolved.error, candidates: resolved.candidates };

  const supabase = getSupabaseAdmin();
  const fields = ['name', 'email', 'phone', 'address', 'city', 'state', 'zip'] as const;
  const changes: Record<string, string> = {};
  for (const f of fields) {
    const v = input[f];
    if (typeof v === 'string' && v.trim()) changes[f] = v.trim();
  }
  if (Object.keys(changes).length === 0) return { error: 'No fields to change were given.' };
  if (changes.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(changes.email)) {
    return { error: `"${changes.email}" does not look like an email address.` };
  }

  const { data: before } = await supabase
    .from('customers')
    .select('name, email, phone, address, city, state, zip')
    .eq('id', resolved.id)
    .single();

  const { error } = await supabase.from('customers').update(changes).eq('id', resolved.id);
  if (error) return { error: error.message };

  const previous: Record<string, unknown> = {};
  for (const k of Object.keys(changes)) previous[k] = (before as any)?.[k] ?? null;
  return { updated: resolved.name, previous, now: changes };
}

// ─── Coupons ─────────────────────────────────────────────────────────────────

const COUPON_TYPES = ['fixed_amount', 'percentage', 'waive_deposit', 'percent_off_balance'];

export async function listCoupons(): Promise<Json> {
  const { data, error } = await getSupabaseAdmin()
    .from('coupon_codes')
    .select('code, type, value, single_use, redeemed, expires_at, created_at')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) return { error: error.message };
  return { coupons: data || [] };
}

export async function createCoupon(input: {
  code: string;
  type: string;
  value?: number;
  expires_at?: string;
  single_use?: boolean;
}): Promise<Json> {
  if (!COUPON_TYPES.includes(input.type)) {
    return { error: `type must be one of: ${COUPON_TYPES.join(', ')}` };
  }
  const needsValue = input.type === 'fixed_amount' || input.type.includes('percent');
  if (needsValue && !(Number(input.value) > 0)) {
    return { error: 'This coupon type needs a value greater than zero.' };
  }
  if (input.type.includes('percent') && Number(input.value) > 100) {
    return { error: 'A percentage coupon cannot exceed 100.' };
  }
  const code = input.code.trim().toUpperCase();
  const supabase = getSupabaseAdmin();
  const { data: existing } = await supabase
    .from('coupon_codes')
    .select('id')
    .eq('code', code)
    .maybeSingle();
  if (existing) return { error: `Coupon ${code} already exists.` };

  const { data, error } = await supabase
    .from('coupon_codes')
    .insert({
      code,
      type: input.type,
      value: needsValue ? Number(input.value) : 0,
      expires_at: input.expires_at || null,
      single_use: input.single_use ?? true,
      redeemed: false,
    })
    .select('code, type, value, single_use, expires_at')
    .single();
  if (error) return { error: error.message };
  return { created: data };
}

export async function deleteCoupon(input: { code: string }): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const code = input.code.trim().toUpperCase();
  const { data: coupon } = await supabase
    .from('coupon_codes')
    .select('id, code, type, value, redeemed')
    .eq('code', code)
    .maybeSingle();
  if (!coupon) return { error: `No coupon named ${code}.` };
  if (coupon.redeemed) {
    return {
      error: `${code} has been redeemed — it is part of an order's record now. Leave it; it cannot be used again.`,
    };
  }
  const { error } = await supabase.from('coupon_codes').delete().eq('id', coupon.id);
  if (error) return { error: error.message };
  return { deleted: coupon.code, was: `${coupon.type} ${coupon.value}` };
}

// ─── Pickup windows ──────────────────────────────────────────────────────────

const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function listPickupWindows(): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const { data: windows, error } = await supabase
    .from('pickup_windows')
    .select('id, label, pickup_date, start_time, end_time, max_slots, active')
    .order('pickup_date', { ascending: true })
    .order('start_time', { ascending: true });
  if (error) return { error: error.message };

  const { data: appts } = await supabase.from('pickup_appointments').select('pickup_window_id');
  const counts: Record<string, number> = {};
  for (const a of appts || []) {
    if (a.pickup_window_id) counts[a.pickup_window_id] = (counts[a.pickup_window_id] || 0) + 1;
  }
  return {
    windows: (windows || []).map((w) => ({ ...w, appointments_booked: counts[w.id] || 0 })),
  };
}

export async function createPickupWindow(input: {
  label?: string;
  pickup_date: string;
  start_time: string;
  end_time: string;
  max_slots?: number;
}): Promise<Json> {
  if (!DATE_RE.test(input.pickup_date)) return { error: 'pickup_date must be YYYY-MM-DD' };
  if (!TIME_RE.test(input.start_time) || !TIME_RE.test(input.end_time)) {
    return { error: 'start_time and end_time must be 24h HH:MM' };
  }
  if (input.end_time <= input.start_time) return { error: 'end_time must be after start_time.' };

  const { data, error } = await getSupabaseAdmin()
    .from('pickup_windows')
    .insert({
      label: input.label || `Pickup ${input.pickup_date}`,
      pickup_date: input.pickup_date,
      start_time: input.start_time,
      end_time: input.end_time,
      max_slots: input.max_slots || 999,
      active: true,
    })
    .select('id, label, pickup_date, start_time, end_time, max_slots')
    .single();
  if (error) return { error: error.message };
  return { created: data, note: 'Customers can book it as soon as their beef is marked ready.' };
}

/** Finds one window by date (plus optional label/time when a date has several). */
async function resolvePickupWindow(
  pickupDate: string,
  hint?: string
): Promise<{ window?: Json & { id: string }; error?: string; candidates?: string[] }> {
  if (!DATE_RE.test(pickupDate)) return { error: 'pickup_date must be YYYY-MM-DD' };
  const { data: windows } = await getSupabaseAdmin()
    .from('pickup_windows')
    .select('id, label, pickup_date, start_time, end_time, max_slots, active')
    .eq('pickup_date', pickupDate)
    .order('start_time');
  let matches = windows || [];
  if (matches.length > 1 && hint) {
    const h = hint.toLowerCase();
    matches = matches.filter(
      (w) => (w.label || '').toLowerCase().includes(h) || String(w.start_time).startsWith(hint)
    );
  }
  if (matches.length === 0) return { error: `No pickup window found on ${pickupDate}.` };
  if (matches.length > 1) {
    return {
      error: 'That date has more than one window — ask Grant which (give its label or start time).',
      candidates: matches.map((w) => `${w.label} ${w.start_time}–${w.end_time} [${w.id}]`),
    };
  }
  return { window: matches[0] as Json & { id: string } };
}

export async function updatePickupWindow(input: {
  pickup_date: string;
  which?: string;
  new_label?: string;
  new_date?: string;
  new_start_time?: string;
  new_end_time?: string;
  new_max_slots?: number;
  active?: boolean;
}): Promise<Json> {
  const found = await resolvePickupWindow(input.pickup_date, input.which);
  if (!found.window) return { error: found.error, candidates: found.candidates };

  const changes: Record<string, unknown> = {};
  if (input.new_label) changes.label = input.new_label;
  if (input.new_date) {
    if (!DATE_RE.test(input.new_date)) return { error: 'new_date must be YYYY-MM-DD' };
    changes.pickup_date = input.new_date;
  }
  if (input.new_start_time) {
    if (!TIME_RE.test(input.new_start_time)) return { error: 'new_start_time must be HH:MM' };
    changes.start_time = input.new_start_time;
  }
  if (input.new_end_time) {
    if (!TIME_RE.test(input.new_end_time)) return { error: 'new_end_time must be HH:MM' };
    changes.end_time = input.new_end_time;
  }
  if (typeof input.new_max_slots === 'number') changes.max_slots = input.new_max_slots;
  if (typeof input.active === 'boolean') changes.active = input.active;
  if (Object.keys(changes).length === 0) return { error: 'No changes were given.' };

  // Anyone already booked into this window planned around its old time.
  const { count } = await getSupabaseAdmin()
    .from('pickup_appointments')
    .select('id', { count: 'exact', head: true })
    .eq('pickup_window_id', found.window.id);

  const { error } = await getSupabaseAdmin()
    .from('pickup_windows')
    .update(changes)
    .eq('id', found.window.id);
  if (error) return { error: error.message };

  return {
    updated: found.window.label,
    changes,
    ...(count
      ? {
          warning: `${count} customer(s) already booked this window — if the date or time moved, they should be told.`,
        }
      : {}),
  };
}

export async function deletePickupWindow(input: {
  pickup_date: string;
  which?: string;
}): Promise<Json> {
  const found = await resolvePickupWindow(input.pickup_date, input.which);
  if (!found.window) return { error: found.error, candidates: found.candidates };

  // Same guard as the admin's delete button: never orphan booked appointments.
  const { count } = await getSupabaseAdmin()
    .from('pickup_appointments')
    .select('id', { count: 'exact', head: true })
    .eq('pickup_window_id', found.window.id);
  if (count && count > 0) {
    return {
      error: `Refused: ${count} appointment(s) are booked into that window. Move or cancel them first, or deactivate the window instead.`,
    };
  }

  const { error } = await getSupabaseAdmin()
    .from('pickup_windows')
    .delete()
    .eq('id', found.window.id);
  if (error) return { error: error.message };
  return { deleted: `${found.window.label} (${found.window.pickup_date})` };
}

// ─── Pricing preview ─────────────────────────────────────────────────────────

/**
 * What-if math for a hanging weight, using the exact computeBalance the real
 * hanging-weight entry uses. Reads only — nothing is saved, nothing is sent.
 */
export async function previewPricing(input: {
  customer: string;
  weight_lbs: number;
}): Promise<Json> {
  const resolved = await resolveSession(input.customer);
  if (!resolved.sessionId) return { error: resolved.error, candidates: resolved.candidates };

  const weight = Number(input.weight_lbs);
  if (!Number.isFinite(weight) || weight <= 0) return { error: 'weight_lbs must be a positive number.' };

  const { data: session } = await getSupabaseAdmin()
    .from('sessions')
    .select(
      `purchase_type, price_per_lb, discount_amount, discount_note, hanging_weight_lbs,
       customers(name), animals(name, price_per_lb, butcher_date),
       payments(amount_cents, surcharge_cents, type, status)`
    )
    .eq('id', resolved.sessionId)
    .single();
  if (!session) return { error: 'Could not load that reservation.' };

  const animal = Array.isArray((session as any).animals)
    ? (session as any).animals[0]
    : (session as any).animals;
  const pricePerLb =
    parseFloat((session as any).price_per_lb) || parseFloat(animal?.price_per_lb) || 0;
  if (!pricePerLb) return { error: 'No price per lb is set on this reservation or its butcher date.' };

  const breakdown = computeBalance({
    hangingWeightLbs: weight,
    pricePerLb,
    payments: (session as any).payments || [],
    discountAmount: (session as any).discount_amount,
  });

  return {
    preview_only: 'Nothing was saved and no email was sent.',
    customer: resolved.customer,
    order: `${(session as any).purchase_type} — ${animal?.name || '?'}`,
    hanging_weight_lbs: weight,
    price_per_lb: pricePerLb,
    total_cost: breakdown.totalCost,
    deposit_credit: breakdown.depositCredit,
    discount: breakdown.discount,
    balance_due: breakdown.balanceDue,
    ...((session as any).hanging_weight_lbs
      ? { already_entered: `${(session as any).hanging_weight_lbs} lbs is already on file for this order.` }
      : {}),
    ...(weight < 50 || weight > 1200
      ? { warning: 'That weight is outside the 50–1200 lb range the real entry accepts.' }
      : {}),
  };
}

// ─── Email history ───────────────────────────────────────────────────────────

/**
 * Did this customer get their emails? Two sources: the app's own send log
 * (notifications rows written when an email goes out) and Resend delivery
 * events (email_events, filled by the webhook once configured).
 */
export async function checkCustomerEmails(input: { customer: string }): Promise<Json> {
  const resolved = await resolveCustomer(input.customer);
  if (!resolved.id) return { error: resolved.error, candidates: resolved.candidates };

  const supabase = getSupabaseAdmin();
  const { data: sessions } = await supabase
    .from('sessions')
    .select('id')
    .eq('customer_id', resolved.id);
  const sessionIds = (sessions || []).map((s) => s.id);

  const [{ data: sends }, { data: events }] = await Promise.all([
    sessionIds.length > 0
      ? supabase
          .from('notifications')
          .select('type, channel, status, sent_at')
          .in('session_id', sessionIds)
          .order('sent_at', { ascending: false })
          .limit(25)
      : Promise.resolve({ data: [] as unknown[] }),
    supabase
      .from('email_events')
      .select('event_type, subject, created_at')
      .eq('to_email', (resolved.email || '').toLowerCase())
      .order('created_at', { ascending: false })
      .limit(25),
  ]);

  return {
    customer: `${resolved.name} <${resolved.email}>`,
    sent_by_app: sends || [],
    delivery_events: events || [],
    note:
      'Delivery tracking began 2026-09-28; emails sent before that date can only appear in the app send log, and not every email writes a send-log row — so absence of records for an older email is NOT proof it was never sent. Delivery events cover every email from 2026-09-28 onward.',
  };
}

// ─── Waitlist ────────────────────────────────────────────────────────────────

const WAITLIST_STATUSES = ['waiting', 'notified', 'converted', 'removed'];

/** The whole waitlist in join order — wagyu notify-mes and sold-out signups alike. */
export async function listWaitlist(): Promise<Json> {
  const { data, error } = await getSupabaseAdmin()
    .from('waitlist')
    .select('id, customer_name, email, phone, animal_type, size_preference, status, notified_at, created_at')
    .order('created_at', { ascending: true });
  if (error) return { error: error.message };
  const entries = (data || []).map((w, i) => ({ position: i + 1, ...w }));
  const byStatus: Record<string, number> = {};
  for (const w of entries) byStatus[w.status] = (byStatus[w.status] || 0) + 1;
  return {
    counts: byStatus,
    entries,
    note: 'Position is join order — first come, first served when a date opens.',
  };
}

/** Updates or removes one waitlist entry, resolved by email (or id when ambiguous). */
export async function updateWaitlistEntry(input: {
  entry: string;
  status?: string;
  phone?: string;
  size_preference?: string;
  animal_type?: string;
  delete_entry?: boolean;
}): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const q = input.entry.trim();

  let rows;
  if (/^[0-9a-f-]{36}$/i.test(q)) {
    const { data } = await supabase.from('waitlist').select('id, customer_name, email, animal_type, size_preference, status').eq('id', q);
    rows = data || [];
  } else {
    const { data } = await supabase
      .from('waitlist')
      .select('id, customer_name, email, animal_type, size_preference, status')
      .or(`email.ilike.%${q}%,customer_name.ilike.%${q}%`);
    rows = data || [];
  }
  if (rows.length === 0) return { error: `No waitlist entry matched "${input.entry}".` };
  if (rows.length > 1) {
    return {
      error: 'More than one waitlist entry matches — ask Grant which one, then pass its id.',
      candidates: rows.map((r) => `${r.customer_name} <${r.email}> — ${r.animal_type}/${r.size_preference} (${r.status}) [${r.id}]`),
    };
  }
  const row = rows[0];

  if (input.delete_entry === true) {
    const { error } = await supabase.from('waitlist').delete().eq('id', row.id);
    if (error) return { error: error.message };
    return { deleted: `${row.customer_name} <${row.email}>` };
  }

  const changes: Record<string, unknown> = {};
  if (input.status) {
    if (!WAITLIST_STATUSES.includes(input.status)) {
      return { error: `status must be one of: ${WAITLIST_STATUSES.join(', ')}` };
    }
    changes.status = input.status;
    if (input.status === 'notified') changes.notified_at = new Date().toISOString();
  }
  if (input.phone) changes.phone = input.phone;
  if (input.size_preference) changes.size_preference = input.size_preference;
  if (input.animal_type) changes.animal_type = input.animal_type;
  if (Object.keys(changes).length === 0) return { error: 'No changes were given.' };

  const { error } = await supabase.from('waitlist').update(changes).eq('id', row.id);
  if (error) return { error: error.message };
  return { updated: `${row.customer_name} <${row.email}>`, changes };
}

// ─── Pickup scheduling ──────────────────────────────────────────────────────

/** "2026-11-08" and "HH:MM" right now at the ranch (America/Denver). */
function ranchNow(): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Denver',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function fmtDay(date: string, options: Intl.DateTimeFormatOptions): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
}

function fmtClock(time: string): string {
  const [h, m] = String(time).split(':').map(Number);
  const hour = h % 12 || 12;
  const period = h >= 12 ? 'PM' : 'AM';
  return m ? `${hour}:${String(m).padStart(2, '0')}${period}` : `${hour}${period}`;
}

/** Windows a customer could actually book right now: active, not past, has room. */
export async function openPickupWindows(): Promise<
  Array<{ id: string; label: string; pickup_date: string; start_time: string; end_time: string; spots_left: number }>
> {
  const supabase = getSupabaseAdmin();
  const now = ranchNow();
  const { data: windows } = await supabase
    .from('pickup_windows')
    .select('id, label, pickup_date, start_time, end_time, max_slots, active, pickup_appointments(id)')
    .eq('active', true)
    .gte('pickup_date', now.date)
    .order('pickup_date')
    .order('start_time');
  return (windows || [])
    .filter(
      (w: any) =>
        !(w.pickup_date === now.date && String(w.end_time).slice(0, 5) <= now.time) &&
        (w.pickup_appointments || []).length < (w.max_slots ?? 999)
    )
    .map((w: any) => ({
      id: w.id,
      label: w.label,
      pickup_date: w.pickup_date,
      start_time: w.start_time,
      end_time: w.end_time,
      spots_left: (w.max_slots ?? 999) - (w.pickup_appointments || []).length,
    }));
}

/**
 * Books a pickup with the same guards as the portal: order must be
 * beef_ready, not already scheduled, and the window active, not past, with
 * room. Sends the pickup-confirmed email (address, calendar link, balance).
 */
export async function bookPickup(sessionId: string, windowId: string): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const now = ranchNow();

  const [{ data: session }, { data: window }, { data: existing }] = await Promise.all([
    supabase
      .from('sessions')
      .select('id, status, balance_due, balance_paid, customers(name, email)')
      .eq('id', sessionId)
      .maybeSingle(),
    supabase
      .from('pickup_windows')
      .select('*, pickup_appointments(id)')
      .eq('id', windowId)
      .maybeSingle(),
    supabase.from('pickup_appointments').select('id').eq('session_id', sessionId).maybeSingle(),
  ]);

  if (!session) return { error: 'Reservation not found.' };
  if (session.status !== 'beef_ready') {
    return { error: `That order is ${String(session.status).replace(/_/g, ' ')} — pickups open once it's marked ready.` };
  }
  if (existing) return { error: 'A pickup is already scheduled for this order — use reschedule_pickup to move it.' };
  if (
    !window ||
    !window.active ||
    window.pickup_date < now.date ||
    (window.pickup_date === now.date && String(window.end_time).slice(0, 5) <= now.time) ||
    (window.pickup_appointments || []).length >= (window.max_slots ?? 999)
  ) {
    return { error: 'That pickup window is no longer available — pick another.' };
  }

  const customer = Array.isArray((session as any).customers)
    ? (session as any).customers[0]
    : (session as any).customers;

  const { error } = await supabase.from('pickup_appointments').insert({
    session_id: sessionId,
    pickup_window_id: windowId,
    is_alternate_pickup: false,
    pickup_person_name: customer?.name || null,
    waiver_signed: false,
  });
  if (error) return { error: error.message };

  const when = `${fmtDay(window.pickup_date, { weekday: 'long', month: 'long', day: 'numeric' })}, ${fmtClock(window.start_time)} – ${fmtClock(window.end_time)}`;

  await sendPickupConfirmationEmail(customer, session as any, window);

  return { scheduled: when, customer: customer?.name, confirmation_email: customer?.email || 'none on file' };
}

/** The pickup-confirmed email — sent on first booking and again on a reschedule (it restates date, time, and address). */
async function sendPickupConfirmationEmail(
  customer: { name?: string | null; email?: string | null } | null,
  session: { balance_due?: unknown; balance_paid?: boolean | null },
  window: { pickup_date: string; start_time: string; end_time: string }
): Promise<void> {
  if (!customer?.email || String(customer.email).endsWith('@invite.legacylandandcattleco.com')) return;
  try {
    const { build, pickupConfirmed, PICKUP_ADDRESS } = await import('@/lib/email-content');
    const stamp = (t: string) => `${window.pickup_date.replace(/-/g, '')}T${String(t).slice(0, 5).replace(':', '')}00`;
    const calendarUrl = `https://calendar.google.com/calendar/render?${new URLSearchParams({
      action: 'TEMPLATE',
      text: 'Beef Pickup — Legacy Land & Cattle',
      dates: `${stamp(window.start_time)}/${stamp(window.end_time)}`,
      ctz: 'America/Denver',
      location: PICKUP_ADDRESS,
    })}`;
    const { subject, html } = build(pickupConfirmed, {
      firstName: customer.name?.split(' ')[0] ?? 'there',
      dayOfWeek: fmtDay(window.pickup_date, { weekday: 'long' }),
      pickupDate: fmtDay(window.pickup_date, { weekday: 'long', month: 'long', day: 'numeric' }),
      pickupTime: `${fmtClock(window.start_time)} – ${fmtClock(window.end_time)}`,
      pickupPerson: customer.name || '',
      balanceDue: session.balance_paid ? 0 : Number(session.balance_due) || 0,
      calendarUrl,
    });
    const { Resend } = await import('resend');
    await new Resend(process.env.RESEND_API_KEY).emails.send({
      from: 'Legacy Land & Cattle <orders@legacylandandcattleco.com>',
      to: customer.email,
      subject,
      html,
    });
  } catch (emailErr) {
    console.error('Pickup confirmation email failed:', emailErr);
  }
}

/**
 * Moves an existing pickup appointment to a different window, in place — the
 * appointment row (waiver, pickup person) is preserved, only the window
 * changes. Same guards as booking on the target window, and the customer gets
 * a fresh confirmation email with the new time.
 */
export async function reschedulePickupCore(sessionId: string, windowId: string): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const now = ranchNow();

  const [{ data: session }, { data: window }, { data: existing }] = await Promise.all([
    supabase
      .from('sessions')
      .select('id, status, balance_due, balance_paid, customers(name, email)')
      .eq('id', sessionId)
      .maybeSingle(),
    supabase
      .from('pickup_windows')
      .select('*, pickup_appointments(id)')
      .eq('id', windowId)
      .maybeSingle(),
    supabase
      .from('pickup_appointments')
      .select('id, pickup_window_id, pickup_windows(pickup_date, start_time, end_time)')
      .eq('session_id', sessionId)
      .maybeSingle(),
  ]);

  if (!session) return { error: 'Reservation not found.' };
  if (session.status !== 'beef_ready') {
    return { error: `That order is ${String(session.status).replace(/_/g, ' ')} — only ready orders can be rescheduled.` };
  }
  if (!existing) {
    return { error: 'No pickup is scheduled for this order yet — use schedule_pickup to book one.' };
  }
  if (existing.pickup_window_id === windowId) {
    return { error: 'They are already booked into that window.' };
  }
  if (
    !window ||
    !window.active ||
    window.pickup_date < now.date ||
    (window.pickup_date === now.date && String(window.end_time).slice(0, 5) <= now.time) ||
    (window.pickup_appointments || []).length >= (window.max_slots ?? 999)
  ) {
    return { error: 'That pickup window is not available (inactive, past, or full) — pick another.' };
  }

  const { error } = await supabase
    .from('pickup_appointments')
    .update({ pickup_window_id: windowId })
    .eq('id', existing.id);
  if (error) return { error: error.message };

  const prevWin = Array.isArray((existing as any).pickup_windows)
    ? (existing as any).pickup_windows[0]
    : (existing as any).pickup_windows;
  const previous = prevWin
    ? `${fmtDay(prevWin.pickup_date, { weekday: 'long', month: 'long', day: 'numeric' })}, ${fmtClock(prevWin.start_time)} – ${fmtClock(prevWin.end_time)}`
    : 'unknown';
  const when = `${fmtDay(window.pickup_date, { weekday: 'long', month: 'long', day: 'numeric' })}, ${fmtClock(window.start_time)} – ${fmtClock(window.end_time)}`;

  const customer = Array.isArray((session as any).customers)
    ? (session as any).customers[0]
    : (session as any).customers;

  await sendPickupConfirmationEmail(customer, session as any, window);

  return {
    rescheduled: when,
    previous,
    customer: customer?.name,
    confirmation_email: customer?.email || 'none on file',
  };
}

/**
 * Grant's tool: "move Chanel to the Sunday window". Also accepts the resolved
 * (session_id, window_id) form, which is how an approved customer-requested
 * reschedule executes.
 */
export async function reschedulePickup(input: {
  customer?: string;
  pickup_date?: string;
  which?: string;
  session_id?: string;
  window_id?: string;
}): Promise<Json> {
  if (input.session_id && input.window_id) {
    return reschedulePickupCore(input.session_id, input.window_id);
  }
  if (!input.customer || !input.pickup_date) {
    return { error: 'customer and pickup_date (of the NEW window) are required.' };
  }
  const resolved = await resolveSession(input.customer);
  if (!resolved.sessionId) return { error: resolved.error, candidates: resolved.candidates };
  const found = await resolvePickupWindow(input.pickup_date, input.which);
  if (!found.window) return { error: found.error, candidates: found.candidates };
  const result = await reschedulePickupCore(resolved.sessionId, found.window.id);
  return { customer: resolved.customer, ...result };
}

/**
 * The customer's secure order link (fresh for ≥60 days) — for beef-ready
 * customers it lands directly on the pickup window picker. For texting.
 */
export async function pickupLink(input: { customer: string }): Promise<Json> {
  const resolved = await resolveSession(input.customer);
  if (!resolved.sessionId) return { error: resolved.error, candidates: resolved.candidates };

  const supabase = getSupabaseAdmin();
  const { data: session } = await supabase
    .from('sessions')
    .select('id, status, access_token, access_token_expires_at, animals(butcher_date)')
    .eq('id', resolved.sessionId)
    .single();
  if (!session) return { error: 'Could not load that reservation.' };

  const animal = Array.isArray((session as any).animals)
    ? (session as any).animals[0]
    : (session as any).animals;
  const { ensureAccessToken, linkLifetime } = await import('@/lib/access-token');
  const token = await ensureAccessToken(resolved.sessionId, session as any, 60, linkLifetime(animal?.butcher_date));

  return {
    customer: resolved.customer,
    status: (session as any).status,
    link: `${PORTAL_URL}/api/token/${token}`,
    note:
      (session as any).status === 'beef_ready'
        ? 'This link lands on the pickup window picker.'
        : 'This link lands wherever their order currently needs them.',
  };
}

/** Grant's tool: "schedule Mark for the Saturday 9am window". */
export async function schedulePickup(input: {
  customer: string;
  pickup_date: string;
  which?: string;
}): Promise<Json> {
  const resolved = await resolveSession(input.customer);
  if (!resolved.sessionId) return { error: resolved.error, candidates: resolved.candidates };
  const found = await resolvePickupWindow(input.pickup_date, input.which);
  if (!found.window) return { error: found.error, candidates: found.candidates };
  const result = await bookPickup(resolved.sessionId, found.window.id);
  return { customer: resolved.customer, ...result };
}

// ─── Prospect creation & invite ─────────────────────────────────────────────

const PORTAL_URL = process.env.PORTAL_URL || 'https://www.legacylandandcattleco.com';

/**
 * Creates a customer record for someone Grant met off-portal and texts them
 * their personal fast-pass link (/start/<id> prefills the booking funnel and
 * the funnel claims this record at booking). If they reply instead of
 * tapping, the SMS webhook matches their phone and the prospect
 * conversation mode walks them toward the same link.
 */
export async function createCustomer(input: {
  name: string;
  phone: string;
  email?: string;
  send_invite?: boolean;
  custom_message?: string;
  referral_source?: string;
}): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const name = String(input.name || '').trim();
  if (!name) return { error: 'A name is required.' };

  const digits = String(input.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits.length !== 10) return { error: `"${input.phone}" does not look like a US phone number.` };
  const prettyPhone = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;

  // Never create a second record for someone we already know.
  const { data: existing } = await supabase
    .from('customers')
    .select('id, name, email, phone')
    .not('phone', 'is', null);
  const phoneClash = (existing || []).find(
    (c) => String(c.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '') === digits
  );
  if (phoneClash) {
    return {
      error: `${phoneClash.name} already has that phone number on file — no new record created. Want me to text them instead?`,
    };
  }
  if (input.email) {
    const { data: emailClash } = await supabase
      .from('customers')
      .select('id, name')
      .eq('email', input.email.toLowerCase().trim())
      .maybeSingle();
    if (emailClash) {
      return { error: `${emailClash.name} already has that email on file — no new record created.` };
    }
  }

  // email/address are NOT NULL; the placeholder email is replaced by their
  // real one the moment they complete the booking form.
  const { data: created, error } = await supabase
    .from('customers')
    .insert({
      name,
      phone: prettyPhone,
      email: input.email?.toLowerCase().trim() || `pending-${digits}@invite.legacylandandcattleco.com`,
      address: '',
      sms_consent: false,
      referral_source: input.referral_source?.trim().slice(0, 200) || null,
    })
    .select('id, name')
    .single();
  if (error) return { error: error.message };

  const link = `${PORTAL_URL}/start/${created.id}`;
  const firstName = name.split(' ')[0];

  if (input.send_invite === false) {
    return { created: created.name, customer_id: created.id, start_link: link, invite_sent: false };
  }

  const message =
    input.custom_message?.trim() ||
    `Hi ${firstName}, this is Rusty with Legacy Land & Cattle. Grant mentioned you'd like to get some beef ordered — happy to help! Tap here to get started: ${link} Or just reply here with what you're looking for and I'll walk you through it.`;

  const sent = await textCustomer({ phone: digits, message });
  return {
    created: created.name,
    start_link: link,
    invite_sent: !sent.error,
    ...(sent.error ? { invite_error: sent.error } : {}),
  };
}

// ─── Waitlist drops (quiet launch, waves, 48-hour head start) ───────────────

const PROGRAM_LABEL: Record<string, string> = {
  grass_fed: 'grass-fed',
  grain_finished: 'grain-finished',
  wagyu: 'Wagyu',
};
const SIZE_UNITS: Record<string, number> = { whole: 1, half: 0.5, quarter: 0.25, any: 0.25 };
const digitsOf = (v: unknown) => String(v || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
const isPlaceholderEmail = (e: string) =>
  e.endsWith('@invite.legacylandandcattleco.com') || e.endsWith('@phone.legacylandandcattleco.com');

/** The animals row a drop is about; errors are phrased for Rusty to relay. */
async function resolveDropDate(butcher_date: string, animal_type?: string) {
  const supabase = getSupabaseAdmin();
  let q = supabase
    .from('animals')
    .select('id, animal_type, butcher_date, total_animals, units_used, quiet')
    .eq('status', 'available')
    .eq('butcher_date', butcher_date);
  if (animal_type) q = q.eq('animal_type', animal_type);
  const { data: rows } = await q;
  if (!rows || rows.length === 0) {
    return { error: `No open butcher date found on ${butcher_date}${animal_type ? ` for ${animal_type}` : ''}.` };
  }
  if (rows.length > 1) {
    return {
      error: `More than one program butchers on ${butcher_date} — pass animal_type.`,
      candidates: rows.map((r) => r.animal_type),
    };
  }
  const a = rows[0];
  return { animal: a, remaining: Math.max(0, Number(a.total_animals) - Number(a.units_used)) };
}

/** Waiting entries that match a program, banned screened out, oldest first. */
async function matchingWaitlist(program: string) {
  const supabase = getSupabaseAdmin();
  const [{ data: entries }, { data: banned }] = await Promise.all([
    supabase
      .from('waitlist')
      .select('id, customer_name, email, phone, animal_type, size_preference, status, notified_at, expires_at, referral_source, created_at')
      .in('status', ['waiting', 'notified'])
      .order('created_at', { ascending: true }),
    supabase.from('customers').select('email, phone').not('banned_at', 'is', null),
  ]);
  const bannedEmails = new Set((banned || []).map((c) => String(c.email || '').toLowerCase()));
  const bannedPhones = new Set((banned || []).map((c) => digitsOf(c.phone)).filter((d) => d.length === 10));
  return (entries || []).filter((e) => {
    if (e.animal_type !== 'any' && e.animal_type !== program) return false;
    const em = String(e.email || '').toLowerCase();
    const ph = digitsOf(e.phone);
    if (em && !isPlaceholderEmail(em) && bannedEmails.has(em)) return false;
    if (ph.length === 10 && bannedPhones.has(ph)) return false;
    return true;
  });
}

function wantsLabel(e: { animal_type: string; size_preference: string }): string {
  const type = e.animal_type === 'any' ? 'any type' : PROGRAM_LABEL[e.animal_type] || e.animal_type;
  const size = e.size_preference === 'any' ? 'any size' : e.size_preference;
  return `${type}, ${size}`;
}

/**
 * Who hears about a butcher date, before anyone is told: the matching waitlist
 * in signup order, with a suggested wave sized to exactly the remaining
 * capacity. Nothing is sent — notify_waitlist (with Grant's YES) does that.
 */
export async function previewWaitlistWave(input: {
  butcher_date: string;
  animal_type?: string;
}): Promise<Json> {
  const resolved = await resolveDropDate(input.butcher_date, input.animal_type);
  if (!resolved.animal) return { error: resolved.error, candidates: resolved.candidates };
  const { animal, remaining } = resolved;
  if (remaining <= 0) return { error: `${input.butcher_date} is fully claimed — nothing to offer.` };

  const entries = await matchingWaitlist(animal.animal_type);
  const waiting = entries.filter((e) => e.status === 'waiting');
  const notified = entries.filter((e) => e.status === 'notified');

  const wave: typeof waiting = [];
  let used = 0;
  for (const e of waiting) {
    const units = SIZE_UNITS[e.size_preference] ?? 0.25;
    if (used + units > remaining + 1e-9) continue;
    used += units;
    wave.push(e);
  }

  const describe = (e: (typeof entries)[number]) => ({
    entry_id: e.id,
    name: e.customer_name,
    wants: wantsLabel(e),
    phone: e.phone || null,
    email: isPlaceholderEmail(String(e.email || '').toLowerCase()) ? null : e.email,
    joined: String(e.created_at).slice(0, 10),
  });

  return {
    butcher_date: animal.butcher_date,
    program: animal.animal_type,
    quiet: animal.quiet,
    remaining_units: remaining,
    suggested_wave: wave.map(describe),
    still_waiting_after_wave: waiting.filter((e) => !wave.includes(e)).map(describe),
    already_notified: notified.map((e) => ({
      ...describe(e),
      notified_at: e.notified_at,
      head_start_ends: e.expires_at,
    })),
    note:
      'To send the invitations, propose notify_waitlist with the chosen entry_ids — Grant approves the exact roster. ' +
      (animal.quiet
        ? 'This date is on quiet launch: not on the website until publish_butcher_date.'
        : 'Heads up: this date is ALREADY public on the website — the head start is only a head start in messaging.'),
  };
}

/**
 * Sends the chosen waitlist entries their 48-hour first-access invitation:
 * a personal start link by text (and email when we have a real one), the
 * entry stamped notified/expires. Grant approved the exact roster via YES.
 */
export async function notifyWaitlist(input: {
  butcher_date: string;
  animal_type?: string;
  entry_ids: string[];
}): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const resolved = await resolveDropDate(input.butcher_date, input.animal_type);
  if (!resolved.animal) return { error: resolved.error, candidates: resolved.candidates };
  const { animal, remaining } = resolved;
  const ids = (input.entry_ids || []).slice(0, 25);
  if (ids.length === 0) return { error: 'No entry_ids given — run preview_waitlist_wave first.' };

  const { getConfig, getPricePerLb, getDepositAmount } = await import('@/lib/config');
  const { build, waitlistDrop } = await import('@/lib/email-content');
  const config = await getConfig();
  const program = animal.animal_type;
  const programLabel = PROGRAM_LABEL[program] || program;

  const dateLabel = new Date(animal.butcher_date + 'T00:00:00').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric',
  });
  const deadline = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const deadlineLabel =
    deadline.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Denver' }) +
    ' at ' +
    deadline.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Denver' });
  const spotsLabel = `${Math.floor(remaining)} whole${Math.floor(remaining) === 1 ? '' : 's'}, ${Math.floor(remaining / 0.5)} halves, or ${Math.floor(remaining / 0.25)} quarters`;

  const BOXED: Record<string, string> = {
    whole: '~325–390 lbs of boxed beef',
    half: '~165–195 lbs of boxed beef',
    quarter: '80–90 lbs of cuts, about half of it ground',
  };

  const sent: string[] = [];
  const skipped: string[] = [];

  for (const entryId of ids) {
    const { data: entry } = await supabase
      .from('waitlist')
      .select('id, customer_name, email, phone, animal_type, size_preference, status, referral_source')
      .eq('id', entryId)
      .maybeSingle();
    if (!entry) { skipped.push(`${entryId}: not found`); continue; }
    if (entry.status !== 'waiting') { skipped.push(`${entry.customer_name}: already ${entry.status}`); continue; }
    if (entry.animal_type !== 'any' && entry.animal_type !== program) {
      skipped.push(`${entry.customer_name}: wants ${entry.animal_type}, this date is ${program}`);
      continue;
    }

    const digits = digitsOf(entry.phone);
    const rawEmail = String(entry.email || '').toLowerCase().trim();
    const realEmail = rawEmail && !isPlaceholderEmail(rawEmail) ? rawEmail : '';
    if (!digits && !realEmail) { skipped.push(`${entry.customer_name}: no phone or email on the entry`); continue; }

    // Banned screen (entries can predate a ban).
    const { customer: existing, facts, banned } = await (await import('@/lib/agent-core')).findCustomerByPhone(digits);
    if (banned) { skipped.push(`${entry.customer_name}: not eligible`); continue; }
    if (existing && facts) { skipped.push(`${entry.customer_name}: already a customer — use their reorder link instead`); continue; }

    // Customer record for the fast-pass link (reuse a prospect; match email too).
    let customerId = existing?.id || '';
    if (!customerId && realEmail) {
      const { data: byEmail } = await supabase
        .from('customers').select('id, banned_at').eq('email', realEmail).is('archived_at', null).maybeSingle();
      if (byEmail?.banned_at) { skipped.push(`${entry.customer_name}: not eligible`); continue; }
      if (byEmail) customerId = byEmail.id;
    }
    if (!customerId) {
      const prettyPhone = digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : '';
      const { data: created, error: insertError } = await supabase
        .from('customers')
        .insert({
          name: entry.customer_name,
          phone: prettyPhone,
          email: realEmail || `pending-${digits}@invite.legacylandandcattleco.com`,
          address: '',
          sms_consent: false,
          referral_source: entry.referral_source || null,
        })
        .select('id')
        .single();
      if (insertError || !created) { skipped.push(`${entry.customer_name}: record failed (${insertError?.message})`); continue; }
      customerId = created.id;
    }

    const link = `${PORTAL_URL}/start/${customerId}`;
    const firstName = String(entry.customer_name).split(' ')[0];
    const size = entry.size_preference;
    const sized = size !== 'any';
    const channels: string[] = [];

    if (realEmail) {
      try {
        const resendKey = process.env.RESEND_API_KEY;
        if (resendKey && resendKey !== 're_placeholder_set_in_vercel') {
          const { Resend } = await import('resend');
          const { subject, html } = build(waitlistDrop, {
            firstName,
            programLabel,
            sizeLabel: sized ? size : null,
            butcherDateLabel: dateLabel,
            pricePerLb: sized ? getPricePerLb(config, size, program) : getPricePerLb(config, 'half', program),
            deposit: sized ? getDepositAmount(config, size, false, program) : null,
            takeHome: sized ? BOXED[size] : null,
            spotsLabel,
            deadlineLabel,
            startLink: link,
          });
          const { error: mailError } = await new Resend(resendKey).emails.send({
            from: 'Legacy Land & Cattle <orders@legacylandandcattleco.com>',
            to: realEmail,
            subject,
            html,
          });
          if (!mailError) channels.push('email');
        }
      } catch (err) {
        console.error('Waitlist drop email failed:', err);
      }
    }

    if (digits.length === 10) {
      const smsBody =
        `Hi ${firstName}, it's Legacy Land & Cattle 🐂 Good news — a ${programLabel} butcher date just opened for ${dateLabel}, and you're on our waitlist${sized ? ` for a ${size}` : ''}. ` +
        `You get a 48-hour head start before we announce it. Still interested? Here's your personal link — info's pre-filled, sign & deposit locks your spot: ${link}\n` +
        `Not this time? No worries, you'll stay on the list. Reply STOP to opt out.`;
      const texted = await textCustomer({ phone: digits, message: smsBody });
      if (!(texted as { error?: string }).error) channels.push('text');
    }

    if (channels.length === 0) { skipped.push(`${entry.customer_name}: every send failed`); continue; }

    await supabase
      .from('waitlist')
      .update({ status: 'notified', notified_at: new Date().toISOString(), expires_at: deadline.toISOString() })
      .eq('id', entry.id);
    sent.push(`${entry.customer_name} (${wantsLabel(entry)}) by ${channels.join(' + ')}`);
  }

  // Grant's record of the drop, by email like the other signup alerts.
  try {
    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey && resendKey !== 're_placeholder_set_in_vercel' && (sent.length || skipped.length)) {
      const { Resend } = await import('resend');
      await new Resend(resendKey).emails.send({
        from: 'Legacy Land & Cattle <orders@legacylandandcattleco.com>',
        to: 'grant@legacylandandcattleco.com',
        subject: `Waitlist drop sent — ${programLabel} ${animal.butcher_date} (${sent.length} notified)`,
        html: `<p><strong>Head start ends:</strong> ${deadlineLabel} (Mountain)</p>
<p><strong>Notified:</strong></p><ul>${sent.map((s) => `<li>${s}</li>`).join('') || '<li>none</li>'}</ul>
<p><strong>Skipped:</strong></p><ul>${skipped.map((s) => `<li>${s}</li>`).join('') || '<li>none</li>'}</ul>`,
      });
    }
  } catch (err) {
    console.error('Waitlist drop summary email failed:', err);
  }

  return {
    notified: sent,
    skipped,
    head_start_ends: `${deadlineLabel} Mountain time`,
    note: animal.quiet
      ? 'The date stays off the website until publish_butcher_date — publish it when the head start ends.'
      : 'This date is already public on the website.',
  };
}

/** Ends the quiet launch: the date appears on the website for everyone. */
export async function publishButcherDate(input: {
  butcher_date: string;
  animal_type?: string;
}): Promise<Json> {
  const resolved = await resolveDropDate(input.butcher_date, input.animal_type);
  if (!resolved.animal) return { error: resolved.error, candidates: resolved.candidates };
  if (!resolved.animal.quiet) return { error: `${input.butcher_date} is already public.` };
  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from('animals').update({ quiet: false }).eq('id', resolved.animal.id);
  if (error) return { error: error.message };
  return {
    published: `${PROGRAM_LABEL[resolved.animal.animal_type] || resolved.animal.animal_type}, ${resolved.animal.butcher_date}`,
    note: 'Now on the website for everyone — homepage flips to RESERVE automatically.',
  };
}

// ─── Customer text threads ──────────────────────────────────────────────────

/** Recent customer-facing SMS exchanges, newest first, names resolved. */
export async function customerTexts(): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const { data: rows, error } = await supabase
    .from('agent_messages')
    .select('counterparty, role, content, created_at')
    .eq('channel', 'customer_sms')
    .order('created_at', { ascending: false })
    .limit(40);
  if (error) return { error: error.message };
  if (!rows || rows.length === 0) return { threads: [], note: 'No customer texts yet.' };

  const { data: customers } = await supabase
    .from('customers')
    .select('name, phone')
    .not('phone', 'is', null);
  const nameByPhone: Record<string, string> = {};
  for (const c of customers || []) {
    nameByPhone[String(c.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '')] = c.name;
  }

  const messages = rows.reverse().map((r) => {
    const text = Array.isArray(r.content)
      ? (r.content as Array<{ text?: string }>).map((b) => b.text || '').join(' ')
      : String(r.content);
    return {
      who: nameByPhone[r.counterparty || ''] || `unknown (${r.counterparty})`,
      direction: r.role === 'user' ? 'from them' : 'our reply',
      text: text.slice(0, 300),
      at: r.created_at,
    };
  });
  return { messages };
}

/**
 * The delivery log: what Twilio reported back about our outbound texts
 * (sent / delivered / undelivered / failed), written by the status webhook.
 * Optionally filtered to one customer's phone.
 */
export async function checkSmsDelivery(input?: { customer?: string; limit?: number }): Promise<Json> {
  const supabase = getSupabaseAdmin();
  let query = supabase
    .from('sms_delivery')
    .select('to_phone, status, error_code, updated_at')
    .order('updated_at', { ascending: false })
    .limit(Math.min(Math.max(input?.limit ?? 20, 1), 50));

  let forName: string | null = null;
  if (input?.customer) {
    const resolved = await resolveCustomer(input.customer);
    if (resolved.error) return resolved as Json;
    const { data: cust } = await supabase
      .from('customers')
      .select('name, phone')
      .eq('id', resolved.id!)
      .maybeSingle();
    const digits = String(cust?.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
    if (!digits) return { error: `${cust?.name || input.customer} has no phone number on file.` };
    forName = cust?.name || resolved.name || input.customer;
    query = query.like('to_phone', `%${digits}`);
  }

  const { data: rows, error } = await query;
  if (error) return { error: error.message };

  const { data: customers } = await supabase
    .from('customers')
    .select('name, phone')
    .not('phone', 'is', null);
  const nameByPhone: Record<string, string> = {};
  for (const c of customers || []) {
    nameByPhone[String(c.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '')] = c.name;
  }

  const messages = (rows || []).map((r) => {
    const digits = String(r.to_phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
    return {
      to: nameByPhone[digits] || r.to_phone,
      status: r.status,
      error_code: r.error_code || undefined,
      at: r.updated_at,
    };
  });

  return {
    for: forName || 'all recent outbound texts',
    messages,
    note:
      'Delivery tracking began 2026-10-31 — texts sent before then have no rows here, which proves nothing about them. "sent" means handed to the carrier; "delivered" is confirmed by the handset; "undelivered"/"failed" with an error code means it did not arrive.',
  };
}

/**
 * The ranch number's call history, straight from Twilio's call log — nothing
 * is stored on our side. The number forwards to Grant's cell, so his phone
 * only ever shows the ranch number; this answers "who actually called?".
 * Callers are matched to customers by phone, like the SMS threads are.
 */
export async function callLog(input?: { days?: number; limit?: number }): Promise<Json> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const ranchNumber = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !ranchNumber) {
    return { error: 'Twilio is not configured, so the call log cannot be read.' };
  }

  const days = Math.min(Math.max(Math.round(input?.days ?? 7), 1), 90);
  const limit = Math.min(Math.max(Math.round(input?.limit ?? 25), 1), 50);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const base = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`;

  // Inbound calls TO the ranch number. The forwarded leg to Grant's cell is a
  // child call; its status says whether he actually picked up.
  const res = await fetch(
    `${base}?To=${encodeURIComponent(ranchNumber)}&StartTime%3E=${since}&PageSize=${limit}`,
    { headers: { Authorization: `Basic ${auth}` } }
  );
  if (!res.ok) {
    return { error: `Twilio call log request failed (${res.status}).` };
  }
  const data = (await res.json()) as {
    calls?: Array<{
      sid: string;
      from: string;
      from_formatted?: string;
      status: string;
      start_time: string;
      duration: string | null;
    }>;
  };
  const calls = data.calls || [];
  if (calls.length === 0) {
    return { calls: [], note: `No calls to the ranch number in the last ${days} day(s).` };
  }

  // The forward legs (parent_call_sid points back at the inbound call).
  const legByParent: Record<string, { status: string; duration: number }> = {};
  const adminCell = process.env.ADMIN_SMS_TO;
  if (adminCell) {
    try {
      const legRes = await fetch(
        `${base}?To=${encodeURIComponent(adminCell)}&StartTime%3E=${since}&PageSize=100`,
        { headers: { Authorization: `Basic ${auth}` } }
      );
      if (legRes.ok) {
        const legData = (await legRes.json()) as {
          calls?: Array<{ parent_call_sid?: string | null; status: string; duration: string | null }>;
        };
        for (const leg of legData.calls || []) {
          if (leg.parent_call_sid) {
            legByParent[leg.parent_call_sid] = {
              status: leg.status,
              duration: Number(leg.duration) || 0,
            };
          }
        }
      }
    } catch {
      // The forward legs are a nicety — the inbound list stands on its own.
    }
  }

  const supabase = getSupabaseAdmin();
  const { data: customers } = await supabase
    .from('customers')
    .select('name, phone')
    .not('phone', 'is', null);
  const nameByPhone: Record<string, string> = {};
  // Waitlist signups fill in after customers, so a customer match always wins.
  const { data: waitlisted } = await supabase
    .from('waitlist')
    .select('customer_name, phone, animal_type, size_preference')
    .eq('status', 'waiting')
    .not('phone', 'is', null);
  for (const w of waitlisted || []) {
    const digits = String(w.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
    if (digits.length !== 10) continue;
    const type = w.animal_type === 'any' ? '' : String(w.animal_type || '').replace('_', '-');
    const size = w.size_preference === 'any' ? '' : w.size_preference;
    const wants = [type, size].filter(Boolean).join(' ');
    nameByPhone[digits] = `${w.customer_name} (on the waitlist${wants ? ` for ${wants}` : ''})`;
  }
  for (const c of customers || []) {
    nameByPhone[String(c.phone || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '')] = c.name;
  }

  const rows = calls.map((c) => {
    const digits = String(c.from || '').replace(/[^\d]/g, '').replace(/^1(?=\d{10}$)/, '');
    const leg = legByParent[c.sid];
    const durationSec = Number(c.duration) || 0;
    const answered = leg
      ? leg.status === 'completed' && leg.duration > 0
      : c.status === 'completed' && durationSec > 25; // heuristic without a forward leg
    return {
      who: nameByPhone[digits] || `unknown caller (${c.from_formatted || c.from})`,
      number: c.from_formatted || c.from,
      when: new Date(c.start_time).toLocaleString('en-US', {
        timeZone: 'America/Denver',
        weekday: 'short', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit',
      }),
      duration_seconds: durationSec,
      call_status: c.status,
      answered: answered ? 'yes' : leg ? `no (forward leg: ${leg.status})` : 'probably not',
    };
  });

  return {
    calls: rows,
    note:
      `Inbound calls to the ranch number, last ${days} day(s), newest first (Mountain time). ` +
      '"answered" comes from the forwarded leg to Grant\'s cell when Twilio shows one; ' +
      'otherwise a short duration usually means it rang out or hit voicemail.',
  };
}

// ─── Finances (the Financials tab) ───────────────────────────────────────────

const ANIMAL_COST_TYPES = ['purchase', 'feed', 'butcher', 'other'];

/** Adds a cost line to an animal — the same rows the Financials tab shows. */
export async function recordAnimalCost(input: {
  butcher_date: string;
  animal_type: string;
  cost_type: string;
  amount: number;
  description?: string;
  date?: string;
}): Promise<Json> {
  if (!ANIMAL_COST_TYPES.includes(input.cost_type)) {
    return { error: `cost_type must be one of: ${ANIMAL_COST_TYPES.join(', ')}` };
  }
  if (!(Number(input.amount) > 0)) return { error: 'Amount must be greater than zero.' };

  const supabase = getSupabaseAdmin();
  const { data: animal } = await supabase
    .from('animals')
    .select('id, name')
    .eq('butcher_date', input.butcher_date)
    .eq('animal_type', input.animal_type)
    .neq('status', 'archived')
    .maybeSingle();
  if (!animal) return { error: 'No butcher date found for that date and type.' };

  const { data, error } = await supabase
    .from('animal_costs')
    .insert({
      animal_id: animal.id,
      type: input.cost_type,
      description: input.description || null,
      amount: Number(input.amount),
      date: input.date || new Date().toISOString().slice(0, 10),
    })
    .select('type, description, amount, date')
    .single();
  if (error) return { error: error.message };
  return { recorded_on: animal.name, cost: data, note: 'Shows on the Financials tab immediately.' };
}

interface CostLine {
  id: string;
  type: string;
  description: string | null;
  amount: number;
  date: string | null;
}

/**
 * One cost line, found the way Grant talks about it — the animal, the cost
 * type, and (when the animal has several lines of that type) its current
 * amount — so the approval text he reads never contains a UUID.
 */
async function findAnimalCost(input: {
  butcher_date: string;
  animal_type: string;
  cost_type: string;
  current_amount?: number;
}): Promise<{ error: string } | { animal: { id: string; name: string }; cost: CostLine }> {
  if (!ANIMAL_COST_TYPES.includes(input.cost_type)) {
    return { error: `cost_type must be one of: ${ANIMAL_COST_TYPES.join(', ')}` };
  }
  const supabase = getSupabaseAdmin();
  const { data: animal } = await supabase
    .from('animals')
    .select('id, name')
    .eq('butcher_date', input.butcher_date)
    .eq('animal_type', input.animal_type)
    .neq('status', 'archived')
    .maybeSingle();
  if (!animal) return { error: 'No butcher date found for that date and type.' };

  const { data: lines, error } = await supabase
    .from('animal_costs')
    .select('id, type, description, amount, date')
    .eq('animal_id', animal.id)
    .eq('type', input.cost_type);
  if (error) return { error: error.message };

  const describe = (c: CostLine) =>
    `$${Number(c.amount).toFixed(2)} (${c.description || 'no description'}${c.date ? `, ${c.date}` : ''})`;
  let matches = (lines || []) as CostLine[];
  if (matches.length === 0) return { error: `${animal.name} has no ${input.cost_type} cost lines.` };
  if (input.current_amount !== undefined) {
    const wanted = Number(input.current_amount);
    const filtered = matches.filter((c) => Math.abs(Number(c.amount) - wanted) < 0.005);
    if (filtered.length === 0) {
      return {
        error: `${animal.name} has no ${input.cost_type} line of $${wanted.toFixed(2)} — it has: ${matches
          .map(describe)
          .join('; ')}`,
      };
    }
    matches = filtered;
  }
  if (matches.length > 1) {
    return {
      error: `${animal.name} has ${matches.length} ${input.cost_type} lines — say which by its current amount: ${matches
        .map(describe)
        .join('; ')}`,
    };
  }
  return { animal, cost: matches[0] };
}

/** Corrects an existing cost line in place — wrong amount, description, date, or type. */
export async function updateAnimalCost(input: {
  butcher_date: string;
  animal_type: string;
  cost_type: string;
  current_amount?: number;
  new_amount?: number;
  new_description?: string;
  new_date?: string;
  new_cost_type?: string;
}): Promise<Json> {
  const found = await findAnimalCost(input);
  if ('error' in found) return found;

  const updates: Record<string, unknown> = {};
  if (input.new_amount !== undefined) {
    if (!(Number(input.new_amount) > 0)) {
      return { error: 'New amount must be greater than zero — use delete_animal_cost to remove the line.' };
    }
    updates.amount = Number(input.new_amount);
  }
  if (input.new_description !== undefined) updates.description = input.new_description || null;
  if (input.new_date !== undefined) updates.date = input.new_date;
  if (input.new_cost_type !== undefined) {
    if (!ANIMAL_COST_TYPES.includes(input.new_cost_type)) {
      return { error: `new_cost_type must be one of: ${ANIMAL_COST_TYPES.join(', ')}` };
    }
    updates.type = input.new_cost_type;
  }
  if (Object.keys(updates).length === 0) {
    return { error: 'Nothing to change — give a new amount, description, date, or cost type.' };
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from('animal_costs')
    .update(updates)
    .eq('id', found.cost.id)
    .select('type, description, amount, date')
    .single();
  if (error) return { error: error.message };
  return {
    updated_on: found.animal.name,
    was: {
      type: found.cost.type,
      description: found.cost.description,
      amount: found.cost.amount,
      date: found.cost.date,
    },
    now: data,
    note: 'Shows on the Financials tab immediately.',
  };
}

/** Removes a cost line outright — for duplicates and lines that should never have existed. */
export async function deleteAnimalCost(input: {
  butcher_date: string;
  animal_type: string;
  cost_type: string;
  current_amount?: number;
}): Promise<Json> {
  const found = await findAnimalCost(input);
  if ('error' in found) return found;

  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from('animal_costs').delete().eq('id', found.cost.id);
  if (error) return { error: error.message };
  return {
    deleted_from: found.animal.name,
    deleted: {
      type: found.cost.type,
      description: found.cost.description,
      amount: found.cost.amount,
      date: found.cost.date,
    },
    note: 'Gone from the Financials tab immediately.',
  };
}

/** The Financials tab as numbers: per-animal costs, collected revenue, margin. */
export async function financesReport(): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const [{ data: animals }, { data: sessions }] = await Promise.all([
    supabase
      .from('animals')
      .select('id, name, butcher_date, animal_type, home_raised, animal_costs(type, description, amount, date)')
      .order('butcher_date', { ascending: false }),
    supabase
      .from('sessions')
      .select(
        'animal_id, purchase_type, hanging_weight_lbs, price_per_lb, discount_amount, balance_paid, status, payments(amount_cents, surcharge_cents, status)'
      )
      .not('status', 'in', '("cancelled","draft")'),
  ]);

  // Revenue and still-owed both come from the shared calculator — net of card
  // surcharges, and derived from payments rather than the stored balance_due
  // column, which goes stale (a card payment through the portal once left it
  // behind and this report disagreed with the Financials tab).
  const revenueByAnimal: Record<string, number> = {};
  const outstandingByAnimal: Record<string, number> = {};
  for (const s of sessions || []) {
    const { bankedCents, outstandingCents } = summarizeReservation(s as any);
    revenueByAnimal[s.animal_id] = (revenueByAnimal[s.animal_id] || 0) + bankedCents / 100;
    outstandingByAnimal[s.animal_id] =
      (outstandingByAnimal[s.animal_id] || 0) + outstandingCents / 100;
  }

  let totalRevenue = 0;
  let totalCosts = 0;
  const perAnimal = (animals || []).map((a: any) => {
    const costs: AnimalCostRow[] = a.animal_costs || [];
    const costTotal = costs.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
    const byType: Record<string, number> = {};
    for (const c of costs) byType[c.type] = (byType[c.type] || 0) + (Number(c.amount) || 0);
    const revenue = revenueByAnimal[a.id] || 0;
    totalRevenue += revenue;
    totalCosts += costTotal;
    return {
      animal: a.name,
      butcher_date: a.butcher_date,
      type: a.animal_type,
      home_raised: !!a.home_raised,
      revenue_collected: revenue,
      still_owed: outstandingByAnimal[a.id] || 0,
      costs_by_type: byType,
      costs_total: costTotal,
      profit_so_far: revenue - costTotal,
      cost_lines: costs,
    };
  });

  return {
    totals: {
      revenue_collected: totalRevenue,
      costs: totalCosts,
      profit_so_far: totalRevenue - totalCosts,
    },
    animals: perAnimal,
  };
}

interface AnimalCostRow {
  type: string;
  description?: string | null;
  amount: number;
  date?: string | null;
}

export async function upcomingPickups(): Promise<Json> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from('pickup_appointments')
    .select(
      `pickup_person_name, pickup_person_phone, confirmed_at,
       pickup_windows(*),
       sessions(purchase_type, status, balance_paid, customers(name, phone))`
    )
    .order('created_at', { ascending: false })
    .limit(40);
  if (error) return { error: error.message };
  return { appointments: data || [] };
}
