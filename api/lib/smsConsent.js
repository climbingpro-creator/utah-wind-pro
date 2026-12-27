/**
 * Who may be texted, and when.
 *
 * Consent lives in user_preferences.alerts under `sms_` keys. Only
 * /api/sms-verify writes them; they are never accepted from or returned to a
 * client through /api/user-preferences.
 */

const CONSENT_PREFIX = 'sms_';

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

/** The number we may text, or null. Consent covers one exact number. */
export function confirmedPhone(prefs) {
  const { sms_verified: verified, sms_verified_phone: phone } = prefs?.alerts || {};
  return verified === true && phone && phone === prefs.phone ? phone : null;
}

/** Read one user's row. Throws on a database error, so a caller never mistakes an outage for "no settings". */
export async function readPreferences(supabase, userId) {
  const { data, error } = await supabase
    .from('user_preferences')
    .select('phone, alerts')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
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
