/**
 * Emergency texts: wording, sending, and who is due one.
 *
 * STOP needs no handler here. Twilio blocks the number itself on toll-free
 * senders and answers later sends with error 21610, which marks the contact as
 * opted out below.
 */
import { getSupabase } from './supabase.js';

const BUSINESS = 'LiftForecast';
const STOP = 'Reply STOP to opt out.';
const OPTED_OUT = 21610;
const UPDATE_MINUTES = 5;
const CANCEL_MINUTES = 10;
const ABANDONED_SECONDS = 30; // longer than TEXT_TIMEOUT_MS, so the send can't still be running
const TEXT_TIMEOUT_MS = 8000;

export function textingConfigured() {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
}

// ── Wording ────────────────────────────────────────────────────
// Plain ASCII: one other character makes a text cost and split twice as much.

const clock = (date) => new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(date).replace(/[^\x20-\x7e]/g, ' ');

export function alertText({ rider, lat, lon, currentFix, isUpdate, now = new Date() }) {
  const position = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  return `${BUSINESS} EMERGENCY: ${rider} ${isUpdate ? 'still needs' : 'needs'} help. `
    + `${currentFix ? 'Location' : 'Last known location'} (latitude, longitude): ${position} at ${clock(now)}. `
    + `Call them. If no answer, call 911 and read out this location. It also works in any map app. ${STOP}`;
}

export function cancelText({ rider, now = new Date() }) {
  return `${BUSINESS}: ${rider} stopped the emergency alert on their watch at ${clock(now)}. Call them to check they are safe. ${STOP}`;
}

export function codeText({ rider, code }) {
  return `${BUSINESS}: ${code} is your code to become ${rider}'s emergency contact. `
    + `Didn't ask for this? Ignore it. Msg & data rates may apply. Reply HELP for help. ${STOP}`;
}

// ── Sending ────────────────────────────────────────────────────

/** Returns { accepted, id, errorCode }. Accepted means Twilio took it, not that it arrived. */
export async function sendText(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  try {
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: process.env.TWILIO_FROM_NUMBER, Body: body }),
      signal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
    });
    const data = await resp.json();
    const errorCode = resp.ok ? data.error_code : data.code || resp.status;
    const accepted = resp.ok && !!data.sid && !errorCode && !['failed', 'undelivered'].includes(data.status);
    if (!accepted) console.error('[emergency-text] not accepted, code', errorCode);
    return { accepted, id: data.sid || null, errorCode: errorCode || null };
  } catch (err) {
    console.error('[emergency-text] send failed:', err.message);
    return { accepted: false, id: null, errorCode: err.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

async function sendAndRecord(contact, kind, body) {
  const supabase = getSupabase();
  const result = await sendText(contact.phone, body);
  const { error } = await supabase.from('emergency_texts').insert({
    user_id: contact.user_id, phone: contact.phone, kind,
    accepted: result.accepted, provider_id: result.id, error_code: result.errorCode && String(result.errorCode),
  });
  if (error) console.error('[emergency-text] log failed:', error.message);
  if (Number(result.errorCode) === OPTED_OUT) {
    await supabase.from('emergency_contacts').update({ opted_out_at: new Date().toISOString() }).eq('id', contact.id);
  }
  return result.accepted;
}

const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const activeContacts = (query, userId) => query.eq('user_id', userId).not('confirmed_at', 'is', null).is('opted_out_at', null);

export async function countContacts(userId) {
  const { count, error } = await activeContacts(
    getSupabase().from('emergency_contacts').select('id', { count: 'exact', head: true }), userId);
  if (error) throw new Error(error.message);
  return count;
}

export async function getRiderName(userId) {
  const { data, error } = await getSupabase()
    .from('emergency_profiles').select('rider_name').eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.rider_name || null;
}

/** For texts, which must go out even if the name can't be read. */
export async function riderNameForText(userId) {
  return await getRiderName(userId).catch(() => null) || 'A LiftForecast rider';
}

/**
 * Texts every contact who is due one: at once, then at most every 5 minutes.
 * The claim is a single UPDATE, so overlapping requests can't text twice, and a
 * failed or abandoned send is retried by the next alert instead of waiting.
 *
 * Returns { total, accepted }. "accepted" counts contacts whose latest text was
 * accepted, including one sent in the last 5 minutes.
 */
export async function textContacts(userId, message) {
  const supabase = getSupabase();
  const { data: due, error } = await activeContacts(
    supabase.from('emergency_contacts').update({ text_state: 'sending', last_text_at: new Date().toISOString() }), userId)
    .or(`text_state.eq.idle,and(text_state.eq.accepted,last_text_at.lt.${ago(UPDATE_MINUTES * 60)}),and(text_state.eq.sending,last_text_at.lt.${ago(ABANDONED_SECONDS)})`)
    .select('id, user_id, phone');
  if (error) throw new Error(error.message);

  const sent = await Promise.all(due.map(async (contact) => {
    const accepted = await sendAndRecord(contact, 'alert', message);
    const { error: saveError } = await supabase.from('emergency_contacts')
      .update(accepted ? { text_state: 'accepted', told: true } : { text_state: 'idle' }).eq('id', contact.id);
    if (saveError) console.error('[emergency-text] state not saved:', saveError.message);
    return { id: contact.id, accepted };
  }));

  const { data: contacts, error: readError } = await activeContacts(
    supabase.from('emergency_contacts').select('id, text_state'), userId);
  if (readError) {
    // The texts went out, so report those instead of failing the alert.
    return { total: sent.length, accepted: sent.filter((s) => s.accepted).length };
  }
  const acceptedNow = new Set(sent.filter((s) => s.accepted).map((s) => s.id));
  return {
    total: contacts.length,
    accepted: contacts.filter((c) => acceptedNow.has(c.id) || c.text_state === 'accepted').length,
  };
}

/**
 * Tells contacts the alert was stopped. At most once per 10 minutes each: after
 * that they are left believing the rider needs help, which is the safe mistake.
 * Returns { told, notified }: contacts who had been alerted, and how many of
 * them this reached.
 */
export async function textCancelled(userId, message) {
  const supabase = getSupabase();
  const { count: told, error: countError } = await activeContacts(
    supabase.from('emergency_contacts').select('id', { count: 'exact', head: true }), userId).eq('told', true);
  if (countError) throw new Error(countError.message);

  const { data: due, error } = await activeContacts(
    supabase.from('emergency_contacts')
      .update({ told: false, text_state: 'idle', last_cancel_at: new Date().toISOString() }), userId)
    .eq('told', true)
    .or(`last_cancel_at.is.null,last_cancel_at.lt.${ago(CANCEL_MINUTES * 60)}`)
    .select('id, user_id, phone');
  if (error) throw new Error(error.message);

  const results = await Promise.all(due.map(async (contact) => {
    const accepted = await sendAndRecord(contact, 'cancel', message);
    if (!accepted) await supabase.from('emergency_contacts').update({ told: true, last_cancel_at: null }).eq('id', contact.id);
    return accepted;
  }));
  return { told, notified: results.filter(Boolean).length };
}
