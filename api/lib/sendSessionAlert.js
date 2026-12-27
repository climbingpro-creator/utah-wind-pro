/**
 * Unified dispatcher for session-alert notifications.
 * Prefers SMS (Twilio) when a confirmed number is given, falls back to web push.
 *
 * Env (optional — gracefully degrades):
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
 *   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_MAILTO
 */
import webpush from 'web-push';

const VAPID_PUBLIC  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const VAPID_MAILTO  = process.env.VAPID_MAILTO || 'mailto:hello@utahwindfinder.com';

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_MAILTO, VAPID_PUBLIC, VAPID_PRIVATE);
}

/**
 * @param {object} opts
 * @param {string}  [opts.phone]    - confirmed E.164 number, from confirmedPhone()
 * @param {object}  [opts.pushSub]  - Web push subscription JSON
 * @param {string}  opts.spotName   - Human-readable spot name
 * @param {string}  opts.message    - Pre-formatted alert body
 * @returns {Promise<{ method: 'sms'|'push'|'none', success: boolean, reason?: string }>} `reason` is why the text failed
 */
export async function sendSessionAlert({ phone, pushSub, spotName, message }) {
  let reason;
  if (phone) {
    const result = await trySms(phone, `${message} Reply STOP to opt out.`);
    if (result.success) return result;
    reason = result.reason;
  }

  if (pushSub) {
    const result = await tryPush(pushSub, spotName, message);
    if (result.success) return result;
  }

  return { method: 'none', success: false, reason };
}

/**
 * Format the punchy notification message.
 */
export function formatAlertMessage({ peakSpeed, discipline, spotName, dayLabel, startStr, endStr }) {
  return `LiftForecast: ${peakSpeed}mph ${discipline} session at ${spotName}! ${dayLabel} ${startStr}-${endStr}. Don't miss it.`;
}

// ── SMS via Twilio REST ──────────────────────────────────────

const TWILIO_OPTED_OUT = 21610;
const TEXT_TIMEOUT_MS = 8000;

export function isSmsConfigured() {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
}

/** `success` means Twilio accepted the text, not that it was delivered. */
export async function trySms(phone, body) {
  const sid  = process.env.TWILIO_ACCOUNT_SID;
  const tok  = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;

  if (!isSmsConfigured()) {
    console.warn('[sendSessionAlert] Twilio not configured — SMS skipped');
    return { method: 'sms', success: false, reason: 'twilio-not-configured' };
  }

  try {
    const auth = Buffer.from(`${sid}:${tok}`).toString('base64');
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: phone, From: from, Body: body }),
        signal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
      },
    );

    if (!resp.ok) {
      const text = await resp.text();
      const code = Number(/"code":\s*(\d+)/.exec(text)?.[1]);
      // Twilio's message can include the phone number, so log only its code.
      console.error(`[sendSessionAlert] Twilio ${resp.status}, code ${code}`);
      const optedOut = code === TWILIO_OPTED_OUT;
      return { method: 'sms', success: false, reason: optedOut ? 'opted-out' : 'sms-failed' };
    }

    return { method: 'sms', success: true };
  } catch (err) {
    console.error('[sendSessionAlert] SMS error:', err.message);
    return { method: 'sms', success: false, reason: err.name === 'TimeoutError' ? 'timeout' : 'sms-failed' };
  }
}

// ── Web Push ────────────────────────────────────────────────

async function tryPush(pushSub, spotName, body) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.warn('[sendSessionAlert] VAPID not configured — push skipped');
    return { method: 'push', success: false };
  }

  try {
    const payload = JSON.stringify({
      title: `Session Alert: ${spotName}`,
      body,
      icon: '/icons/icon-192.png',
      tag: `session-alert-${spotName}`,
    });

    await webpush.sendNotification(pushSub, payload);
    return { method: 'push', success: true };
  } catch (err) {
    console.error('[sendSessionAlert] Push error:', err.message);
    return { method: 'push', success: false };
  }
}
