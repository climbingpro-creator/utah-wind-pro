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
const TEXT_TIMEOUT_MS = 8000;
const NEVER_CONNECTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

export function textingConfigured() {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
}

// ── Wording ────────────────────────────────────────────────────
// Plain ASCII: one other character makes a text cost and split twice as much.

const clock = (date) => new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(date).replace(/[^\x20-\x7e]/g, ' ');

/** fixAt is when the watch got the position, or null when that isn't known. */
export function alertText({ rider, lat, lon, fixAt = null, isUpdate, now = new Date() }) {
  return `${BUSINESS} EMERGENCY: ${rider} ${isUpdate ? 'still needs' : 'needs'} help. `
    + `Last known location (latitude, longitude): ${lat.toFixed(5)}, ${lon.toFixed(5)}`
    + `${fixAt ? ` at ${clock(fixAt)}` : `. It may be old. Sent ${clock(now)}`}. `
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

/**
 * Returns { accepted, unanswered, id, errorCode }.
 * accepted: Twilio took it, which doesn't prove it arrived.
 * unanswered: it may have gone out, but nothing proves it.
 */
export async function sendText(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  let resp;
  try {
    resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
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
    // 502 and 504 come from a gateway, which can't know whether Twilio took the text.
    return { accepted, unanswered: [502, 504].includes(resp.status), id: data.sid || null, errorCode: errorCode || null };
  } catch (err) {
    console.error('[emergency-text] send failed:', err.message);
    const refused = NEVER_CONNECTED.includes(err.cause?.code) || (resp && !resp.ok && ![502, 504].includes(resp.status));
    return { accepted: false, unanswered: !refused, id: null, errorCode: err.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

async function sendAndRecord(contact, kind, body) {
  const supabase = getSupabase();
  const result = await sendText(contact.phone, body);
  const { error } = await supabase.from('emergency_texts').insert({
    user_id: contact.user_id, phone: contact.phone, kind,
    accepted: result.unanswered ? null : result.accepted,
    provider_id: result.id, error_code: result.errorCode && String(result.errorCode),
  });
  if (error) console.error('[emergency-text] log failed:', error.message);
  if (Number(result.errorCode) === OPTED_OUT) {
    await supabase.from('emergency_contacts').update({ opted_out_at: new Date().toISOString() }).eq('id', contact.id);
  }
  return result;
}

const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const confirmedContacts = (query, userId) => query.eq('user_id', userId).not('confirmed_at', 'is', null);
const MAY_BE_ALERTED = 'told.is.true,text_state.eq.sending';
const activeContacts = (query, userId) => confirmedContacts(query, userId).is('opted_out_at', null);

/** Returns { active, optedOut }. */
export async function countContacts(userId) {
  const { data, error } = await confirmedContacts(
    getSupabase().from('emergency_contacts').select('opted_out_at'), userId);
  if (error) throw new Error(error.message);
  const optedOut = data.filter((c) => c.opted_out_at).length;
  return { active: data.length - optedOut, optedOut };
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
 * The claim is a single UPDATE, so overlapping requests can't text twice.
 *
 * A contact stays 'sending' until Twilio answers. If it never does, or this
 * function is cut off, the text may still have gone out. So 'sending' uses up
 * the 5 minutes and gets the "stopped" text, but never counts as accepted.
 * Only a clear refusal is retried by the next alert.
 *
 * Returns { total, active, optedOut, accepted, unanswered }. total includes
 * contacts who opted out, so the rider sees that someone wasn't reached.
 */
export async function textContacts(userId, message) {
  const supabase = getSupabase();
  const updateDue = ago(UPDATE_MINUTES * 60);

  // The claim below forgets that an unanswered text may have gone out, so note it first.
  const { error: noteError } = await activeContacts(
    supabase.from('emergency_contacts').update({ told: true }), userId).eq('text_state', 'sending').lt('last_text_at', updateDue);
  if (noteError) console.error('[emergency-text] unanswered text not noted:', noteError.message);

  const claimedAt = new Date().toISOString();
  const { data: due, error } = await activeContacts(
    supabase.from('emergency_contacts').update({ text_state: 'sending', last_text_at: claimedAt }), userId)
    .or(`text_state.eq.idle,last_text_at.lt.${updateDue}`)
    .select('id, user_id, phone');
  if (error) throw new Error(error.message);

  const sent = await Promise.all(due.map(async (contact) => {
    const result = await sendAndRecord(contact, 'alert', message);
    if (!result.unanswered) {
      // Only if this claim still stands: the rider may have stopped the alert meanwhile.
      const { error: saveError } = await supabase.from('emergency_contacts')
        .update(result.accepted ? { text_state: 'accepted', told: true } : { text_state: 'idle' })
        .eq('id', contact.id).eq('text_state', 'sending').eq('last_text_at', claimedAt);
      if (saveError) console.error('[emergency-text] state not saved:', saveError.message);
    }
    return { ...result, id: contact.id };
  }));

  const { data: contacts, error: readError } = await confirmedContacts(
    supabase.from('emergency_contacts').select('id, text_state, opted_out_at'), userId);
  if (readError) {
    // The texts went out, so report those instead of failing the alert.
    const optedOut = sent.filter((s) => Number(s.errorCode) === OPTED_OUT).length;
    return {
      total: sent.length,
      active: sent.length - optedOut,
      optedOut,
      accepted: sent.filter((s) => s.accepted).length,
      unanswered: sent.filter((s) => s.unanswered).length,
    };
  }
  const acceptedNow = new Set(sent.filter((s) => s.accepted).map((s) => s.id));
  const active = contacts.filter((c) => !c.opted_out_at);
  const accepted = active.filter((c) => acceptedNow.has(c.id) || c.text_state === 'accepted');
  return {
    total: contacts.length,
    active: active.length,
    optedOut: contacts.length - active.length,
    accepted: accepted.length,
    unanswered: active.filter((c) => c.text_state === 'sending' && !accepted.includes(c)).length,
  };
}

/**
 * Tells contacts the alert was stopped, including any whose alert text got no
 * answer. At most once per 10 minutes each: after that they are left believing
 * the rider needs help, which is the safe mistake.
 *
 * Returns { told, notified }: contacts who had, or may have, been alerted, and
 * how many of them this reached. For a day, told includes a contact who opted
 * out after an alert, because nobody can text them that it was stopped.
 */
export async function textCancelled(userId, message) {
  const supabase = getSupabase();
  const { count: told, error: countError } = await confirmedContacts(
    supabase.from('emergency_contacts').select('id', { count: 'exact', head: true }), userId)
    .or(MAY_BE_ALERTED).or(`opted_out_at.is.null,last_text_at.gt.${ago(86_400)}`);
  if (countError) throw new Error(countError.message);

  const { data: due, error } = await activeContacts(
    supabase.from('emergency_contacts')
      .update({ told: false, text_state: 'idle', last_cancel_at: new Date().toISOString() }), userId)
    .or(MAY_BE_ALERTED)
    .or(`last_cancel_at.is.null,last_cancel_at.lt.${ago(CANCEL_MINUTES * 60)}`)
    .select('id, user_id, phone');
  if (error) throw new Error(error.message);

  const results = await Promise.all(due.map(async (contact) => {
    const { accepted, unanswered } = await sendAndRecord(contact, 'cancel', message);
    if (accepted || unanswered) {
      // The claim above made this contact idle. If they aren't now, the rider sent
      // again meanwhile and "stopped" may be their newest text, so the next alert
      // corrects it at once. At most one extra text per stop.
      const { error: dueError } = await supabase.from('emergency_contacts')
        .update({ text_state: 'idle', told: true }).eq('id', contact.id).neq('text_state', 'idle');
      if (dueError) console.error('[emergency-text] contact not made due again:', dueError.message);
    }
    if (!accepted) {
      // An unanswered one may have gone out, so it keeps its 10 minutes.
      await supabase.from('emergency_contacts')
        .update({ told: true, ...(!unanswered && { last_cancel_at: null }) }).eq('id', contact.id);
    }
    return accepted;
  }));
  return { told, notified: results.filter(Boolean).length };
}
