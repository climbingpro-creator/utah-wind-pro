/**
 * Who may be texted, and when.
 *
 * Consent lives in user_preferences.alerts under `sms_` keys. They are never
 * accepted from or returned to a client through /api/user-preferences, but a
 * signed-in user can write to their own row directly. So a confirmation counts
 * only with a signature that needs the server's key.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const CONSENT_PREFIX = 'sms_';
export const CODE_LIFE_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const MAX_WRITES = 10;
const UNIQUE_VIOLATION = '23505'; // someone else created the row first

export const DEFAULT_ALERTS = {
  windThreshold: 12,
  glassNotify: true,
  thermalNotify: true,
  severeNotify: true,
  dailyBriefing: true,
  quietStart: '22:00',
  quietEnd: '07:00',
};

/** Country code 1 only (US, Canada, some Caribbean islands), as +1XXXXXXXXXX. Anything else is null. */
export function toUsPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === '1') return `+${digits}`;
  return null;
}

export function withoutConsent(alerts) {
  return Object.fromEntries(
    Object.entries(alerts || {}).filter(([key]) => !key.startsWith(CONSENT_PREFIX)),
  );
}

export function onlyConsent(alerts) {
  return Object.fromEntries(
    Object.entries(alerts || {}).filter(([key]) => key.startsWith(CONSENT_PREFIX)),
  );
}

/** Sign values with the server's key. `purpose` keeps one kind of signature from passing as another. */
export function sign(purpose, ...values) {
  return createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(JSON.stringify([purpose, ...values]))
    .digest('hex');
}

export function sameSignature(a, b) {
  const [left, right] = [a, b].map((value) => Buffer.from(String(value)));
  return left.length === right.length && timingSafeEqual(left, right);
}

function signConfirmation(userId, alerts) {
  return sign(
    'sms-confirmed', userId, alerts.sms_verified_phone, alerts.sms_verified_at,
    alerts.sms_consent_at, alerts.sms_consent_version,
  );
}

/** The record that this account confirmed the number `pending` was sent to. */
export function confirmation(userId, pending) {
  const record = {
    sms_verified: true,
    sms_verified_at: new Date().toISOString(),
    sms_verified_phone: pending.phone,
    sms_consent_at: pending.sent_at,
    sms_consent_version: pending.consent,
  };
  return { ...record, sms_proof: signConfirmation(userId, record) };
}

/**
 * The number we may text, or null. Consent covers one account and one exact number.
 * Needs `user_id`, `phone` and `alerts`.
 */
export function confirmedPhone(prefs) {
  const alerts = prefs?.alerts || {};
  const phone = alerts.sms_verified_phone;
  if (!phone || phone !== prefs.phone) return null;
  return sameSignature(alerts.sms_proof, signConfirmation(prefs.user_id, alerts)) ? phone : null;
}

/** Whether a code that was sent can still be entered. */
export function isLive(pending) {
  const age = Date.now() - new Date(pending?.sent_at).getTime();
  return age > -CLOCK_SKEW_MS && age < CODE_LIFE_MS;
}

/** The settings with `pending` as the code waiting to be entered, or with none. */
export function withPending(alerts, pending) {
  const { sms_pending: _old, sms_code: _code, sms_code_sent_at: _sentAt, ...rest } = alerts;
  return pending ? { ...rest, sms_pending: pending } : rest;
}

/** Read one user's row. Throws on a database error, so a caller never mistakes an outage for "no settings". */
export async function readPreferences(supabase, userId) {
  const { data, error } = await supabase
    .from('user_preferences')
    .select('user_id, phone, alerts, updated_at')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Change one user's row without undoing a change made at the same time.
 *
 * `change` gets the stored row, or null, and returns the fields to write, or null
 * to write nothing. The write happens only if the row is still the one `change`
 * saw. Otherwise `change` runs again on the new row, so it can run more than once.
 * Resolves to the saved row, or null if nothing was written.
 */
export async function updatePreferences(supabase, userId, change) {
  for (let attempt = 0; attempt < MAX_WRITES; attempt++) {
    if (attempt) await new Promise((resolve) => { setTimeout(resolve, Math.random() * 25 * attempt); });

    const row = await readPreferences(supabase, userId);
    const fields = change(row);
    if (!fields) return null;

    // Always later than the time it replaces, so no two versions of a row share one.
    const now = new Date(Math.max(Date.now(), row ? Date.parse(row.updated_at) + 1 : 0)).toISOString();
    const table = supabase.from('user_preferences');
    const { data, error } = await (row
      ? table.update({ ...fields, updated_at: now }).eq('user_id', userId).eq('updated_at', row.updated_at)
      : table.insert({ user_id: userId, ...fields, updated_at: now })
    ).select();
    if (error && error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
    if (data?.length) return data[0];
  }
  throw new Error('Settings are being changed too often. Try again.');
}

function minutesOf(value, fallback) {
  const [, h, m] = /^(\d{1,2}):(\d{2})$/.exec(value) || /^(\d{1,2}):(\d{2})$/.exec(fallback);
  return Number(h) * 60 + Number(m);
}

/** Quiet hours are the clock times the rider picked, read as Mountain time. */
export function inQuietHours(alerts, now = new Date()) {
  const start = minutesOf(alerts?.quietStart, DEFAULT_ALERTS.quietStart);
  const end = minutesOf(alerts?.quietEnd, DEFAULT_ALERTS.quietEnd);
  const current = minutesOf(now.toLocaleTimeString('en-US', {
    timeZone: 'America/Denver', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }));
  return start > end ? current >= start || current < end : current >= start && current < end;
}
