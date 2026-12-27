/** Inviting contacts, and the friend's own opt-in. */
import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { US_CANADA_AREA_CODES } from './areaCodes.js';
import { getSupabase } from './supabase.js';
import { codeText, getRiderName, sendText } from './emergencyTexts.js';

export const MAX_CONTACTS = 3;
export const INVITE_DAYS = 7;
const CODE_MINUTES = 10;
const MAX_CODE_TRIES = 5;
const CODES_PER_RIDER = 10; // a day
const CODES_PER_PHONE = 3; // a day

export const CONSENT_TEXT = 'I agree to get texts from LiftForecast (Arcadia INC) at this number when this rider '
  + 'sends or stops an emergency alert. Texts include their name and location. How many depends on the alert: one at '
  + 'once, then up to one every 5 minutes until it is stopped. Msg & data rates may apply. Reply STOP to opt out or '
  + 'HELP for help. I don\'t have to agree to buy or use anything.';

const hash = (value) => createHash('sha256').update(value).digest('hex');

/** For limits on a phone number or IP address. Keyed, because both are easy to guess from a plain hash. */
export const scramble = (value) => createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY).update(value).digest('hex');

const fail = (status, error) => ({ status, error });
const check = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

/** Letters, spaces and . ' - only, because names go into texts: no links and no numbers. */
export function cleanName(input) {
  const name = typeof input === 'string'
    ? input.normalize('NFD').replace(/\p{M}/gu, '').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim() : '';
  return /^[A-Za-z][A-Za-z .'-]{0,39}$/.test(name) && !/\.[A-Za-z]{2}/.test(name) ? name : null;
}

/** US and Canada only. A number written with another country code is refused, not read as a US one. */
export function cleanPhone(input) {
  if (typeof input !== 'string' || /^\s*\+\s*[^1\s]/.test(input)) return null;
  const digits = input.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^\d{3}[2-9]\d{6}$/.test(digits) && US_CANADA_AREA_CODES.has(digits.slice(0, 3)) ? `+1${digits}` : null;
}

// ── Rider ──────────────────────────────────────────────────────

export async function listContacts(userId) {
  const rows = check(await getSupabase().from('emergency_contacts')
    .select('id, name, phone, confirmed_at, opted_out_at, invite_expires_at').eq('user_id', userId).order('created_at'));
  return {
    rider_name: await getRiderName(userId),
    contacts: rows.map((c) => ({
      id: c.id,
      name: c.confirmed_at ? c.name : null,
      phone_end: c.confirmed_at ? c.phone.slice(-4) : null,
      state: c.opted_out_at ? 'opted_out' : c.confirmed_at ? 'ready'
        : new Date(c.invite_expires_at) > new Date() ? 'invited' : 'expired',
    })),
  };
}

export async function saveRiderName(userId, input) {
  const name = cleanName(input);
  if (!name) return fail(400, 'Use your real name: letters A to Z, up to 40 characters.');
  check(await getSupabase().from('emergency_profiles')
    .upsert({ user_id: userId, rider_name: name, updated_at: new Date().toISOString() }));
  return { rider_name: name };
}

export async function invite(userId) {
  if (!await getRiderName(userId)) return fail(400, 'Save your name first, so your contact knows who is asking.');
  const supabase = getSupabase();
  check(await supabase.from('emergency_contacts').delete()
    .eq('user_id', userId).is('confirmed_at', null).lt('invite_expires_at', new Date().toISOString()));

  const token = randomBytes(32).toString('base64url');
  const { id } = check(await supabase.from('emergency_contacts').insert({
    user_id: userId,
    invite_hash: hash(token),
    invite_expires_at: new Date(Date.now() + INVITE_DAYS * 86_400_000).toISOString(),
  }).select('id').single());

  // Counted after inserting, so two requests at once can't both take the last place.
  // Someone who opted out takes no place, so they can be invited back.
  const rows = check(await supabase.from('emergency_contacts').select('id').eq('user_id', userId).is('opted_out_at', null));
  if (rows.length > MAX_CONTACTS) {
    check(await supabase.from('emergency_contacts').delete().eq('id', id));
    return fail(400, `You can have up to ${MAX_CONTACTS} contacts and invitations. Remove one first.`);
  }
  return { token };
}

export async function removeContact(userId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id || '')) return fail(400, 'Contact not found.');
  check(await getSupabase().from('emergency_contacts').delete().eq('user_id', userId).eq('id', id));
  return { removed: true };
}

// ── Friend ─────────────────────────────────────────────────────

const NOT_VALID = fail(404, 'This link has expired or was already used. Ask for a new one.');

async function openInvite(token) {
  if (typeof token !== 'string' || token.length !== 43) return null;
  return check(await getSupabase().from('emergency_contacts').select('*')
    .eq('invite_hash', hash(token)).is('confirmed_at', null)
    .gt('invite_expires_at', new Date().toISOString()).maybeSingle());
}

export async function viewInvite(token) {
  const contact = await openInvite(token);
  return contact ? { rider_name: await getRiderName(contact.user_id), consent_text: CONSENT_TEXT } : NOT_VALID;
}

/**
 * Takes a place for one code text, or returns null when the rider or the number
 * has had too many. Logged before counting, so requests at the same moment all
 * count. The number's own count survives the rider's account being deleted.
 */
async function reserveCode(userId, phone) {
  const supabase = getSupabase();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const phoneHash = scramble(`phone|${phone}`);
  check(await supabase.from('emergency_code_requests').delete().lt('created_at', dayAgo));
  const request = check(await supabase.from('emergency_code_requests').insert({ phone_hash: phoneHash }).select('id').single());
  const log = check(await supabase.from('emergency_texts').insert({ user_id: userId, phone, kind: 'code' }).select('id').single());

  const byPhone = check(await supabase.from('emergency_code_requests').select('id').eq('phone_hash', phoneHash));
  const byRider = check(await supabase.from('emergency_texts').select('id')
    .eq('kind', 'code').eq('user_id', userId).gt('created_at', dayAgo));
  if (byPhone.length <= CODES_PER_PHONE && byRider.length <= CODES_PER_RIDER) return log.id;

  check(await supabase.from('emergency_code_requests').delete().eq('id', request.id));
  check(await supabase.from('emergency_texts').delete().eq('id', log.id));
  return null;
}

/** Records the friend's agreement, then texts a code to prove the number is theirs. */
export async function agree(token, { name, phone, agreed }) {
  const contact = await openInvite(token);
  if (!contact) return NOT_VALID;
  const cleanedName = cleanName(name);
  const cleanedPhone = cleanPhone(phone);
  if (!cleanedName) return fail(400, 'Enter your name, using letters A to Z.');
  if (!cleanedPhone) return fail(400, 'Enter a US or Canadian mobile number.');
  if (agreed !== true) return fail(400, 'Tick the box to agree to texts.');

  const logId = await reserveCode(contact.user_id, cleanedPhone);
  if (!logId) return fail(429, 'Too many codes were sent today. Try again tomorrow.');

  const supabase = getSupabase();
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  check(await supabase.from('emergency_contacts').update({
    name: cleanedName,
    phone: cleanedPhone,
    consent_at: new Date().toISOString(),
    consent_text: CONSENT_TEXT,
    code_hash: hash(`${contact.id}:${code}`),
    code_expires_at: new Date(Date.now() + CODE_MINUTES * 60_000).toISOString(),
    code_tries: 0,
  }).eq('id', contact.id).is('confirmed_at', null));

  const result = await sendText(cleanedPhone, codeText({ rider: await getRiderName(contact.user_id), code }));
  await supabase.from('emergency_texts').update({
    accepted: result.unanswered ? null : result.accepted,
    provider_id: result.id, error_code: result.errorCode && String(result.errorCode),
  }).eq('id', logId);
  if (Number(result.errorCode) === 21610) {
    return fail(409, 'This number opted out of our texts. Text START to '
      + `${process.env.TWILIO_FROM_NUMBER}, then try again.`);
  }
  return result.accepted ? { code_sent: true } : fail(502, "We couldn't text that number. Check it and try again.");
}

export async function confirmCode(token, input) {
  const contact = await openInvite(token);
  if (!contact) return NOT_VALID;
  const code = typeof input === 'string' ? input.replace(/\D/g, '') : '';
  if (!contact.code_hash || new Date(contact.code_expires_at) < new Date() || contact.code_tries >= MAX_CODE_TRIES) {
    return fail(400, 'That code has expired. Send a new one.');
  }

  const supabase = getSupabase();
  // Spends this try only if no other request spent it first, so guesses can't run in parallel.
  const spent = check(await supabase.from('emergency_contacts').update({ code_tries: contact.code_tries + 1 })
    .eq('id', contact.id).eq('code_tries', contact.code_tries).eq('code_hash', contact.code_hash).select('id'));
  if (!spent.length || hash(`${contact.id}:${code}`) !== contact.code_hash) return fail(400, "That code isn't right.");

  // The code proves they want back in, so an earlier opt-out no longer stands.
  check(await supabase.from('emergency_contacts').delete()
    .eq('user_id', contact.user_id).eq('phone', contact.phone).not('opted_out_at', 'is', null));

  // code_hash again: the number must not have changed since the code was checked.
  const { data, error } = await supabase.from('emergency_contacts').update({
    confirmed_at: new Date().toISOString(), invite_hash: null, invite_expires_at: null, code_hash: null, code_expires_at: null,
  }).eq('id', contact.id).eq('code_hash', contact.code_hash).select('id');
  if (error?.code === '23505') return fail(409, 'This number is already an emergency contact for this rider.');
  if (error) throw new Error(error.message);
  return data.length ? { confirmed: true } : fail(400, "That code isn't right.");
}
