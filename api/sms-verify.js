/**
 * POST /api/sms-verify
 *
 * Actions:
 *   { action: "send-code", phone: "+18015551234", consent: "2026-12-27" }
 *                                             — sends a 6-digit opt-in code; `consent` is the
 *                                               version of the wording the person agreed to
 *   { action: "verify",    code: "123456" }   — confirms the number the code was sent to
 *   { action: "remove" }                      — deletes the number and its confirmation
 *   { action: "status" }                      — what the settings screen should show
 *
 * Code requests are limited; see lib/codeLimit.js. A refusal says when to try again.
 *
 * A new number stays pending until its code is entered, so an earlier confirmed number
 * keeps working. Stores verification state in user_preferences.alerts JSONB to avoid
 * schema changes; see lib/smsConsent.js.
 */
import { randomInt } from 'node:crypto';
import { verifyAuth, getSupabase } from './lib/supabase.js';
import { clientIp, reserveCodeText } from './lib/codeLimit.js';
import { countTry } from './lib/codeTries.js';
import { isSmsConfigured, trySms } from './lib/sendSessionAlert.js';
import {
  CODE_LIFE_MS, DEFAULT_ALERTS, confirmation, confirmedPhone, isLive, readPreferences,
  sameSignature, sign, toUsPhone, updatePreferences, withPending, withoutConsent,
} from './lib/smsConsent.js';

const MAX_TRIES = 5;

function refuseCode(res, { limit, retryAt }) {
  if (!retryAt) {
    return res.status(503).json({ sent: false, reason: 'limit-unavailable', error: "We can't send codes right now. Try again in a few minutes." });
  }
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((new Date(retryAt) - Date.now()) / 1000))));
  return res.status(429).json({
    sent: false,
    reason: limit === 'everyone' ? 'daily-cap' : 'too-many-codes',
    retryAt,
    error: 'Too many codes requested. Try again later.',
  });
}

// Riders can read their own row directly, so the code itself is never stored. They can
// write to it too, so changing the number, the time or the consent breaks the match.
function hashCode(userId, { phone, sent_at: sentAt, consent }, code) {
  return sign('sms-code', userId, phone, sentAt, consent, code);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const auth = await verifyAuth(req);
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });

  const userId = auth.user.id;
  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const action = body?.action;
  const supabase = getSupabase();

  try {
    if (action === 'send-code') {
      const phone = toUsPhone(body?.phone);
      if (!phone) return res.status(400).json({ sent: false, error: 'Valid US phone number required' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body?.consent || '')) {
        return res.status(400).json({ sent: false, reason: 'consent-required', error: 'Agree to receive texts first' });
      }
      if (!isSmsConfigured()) {
        return res.status(200).json({ sent: false, reason: 'twilio-not-configured' });
      }

      const place = await reserveCodeText({ purpose: 'session-alerts', accountId: userId, phone, ip: clientIp(req) });
      if (!place.allowed) return refuseCode(res, place);

      const code = String(randomInt(100000, 1000000));
      const pending = { phone, sent_at: new Date().toISOString(), consent: body.consent, accepted: false };
      pending.hash = hashCode(userId, pending, code);
      const isStillWaiting = (row) => row?.alerts?.sms_pending?.hash === pending.hash;

      let earlier;
      await updatePreferences(supabase, userId, (row) => {
        const alerts = row?.alerts || DEFAULT_ALERTS;
        earlier = isLive(alerts.sms_pending) ? alerts.sms_pending : null;
        pending.paused = alerts.paused === true;
        return { alerts: withPending(alerts, pending) };
      });

      const smsResult = await trySms(
        phone,
        `LiftForecast verification code: ${code}\n\nReply STOP to opt out. Msg & data rates may apply.`
      );

      // Sending takes seconds. If the number was removed or another code requested
      // meanwhile, that wins. A failed resend leaves an earlier code, which did go out, usable.
      await updatePreferences(supabase, userId, (row) => (isStillWaiting(row)
        ? { alerts: withPending(row.alerts, smsResult.success ? { ...pending, accepted: true } : earlier) }
        : null));

      return res.status(200).json({
        sent: smsResult.success,
        reason: smsResult.success ? 'code-sent' : (smsResult.reason || 'sms-failed'),
      });
    }

    if (action === 'verify') {
      const code = String(body?.code || '').trim();
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter 6-digit code' });

      const pending = (await readPreferences(supabase, userId))?.alerts?.sms_pending;
      const isStillWaiting = (row) => !!pending && row?.alerts?.sms_pending?.hash === pending.hash;
      if (!isLive(pending)) return res.status(400).json({ error: 'Code expired — request a new one' });

      // Count the try before checking it, so guesses at the same moment can't share one.
      const tries = await countTry(pending.hash, CODE_LIFE_MS);
      if (tries === null) {
        return res.status(503).json({ reason: 'tries-unavailable', error: "We can't check codes right now. Try again in a few minutes." });
      }
      if (tries > MAX_TRIES) return res.status(400).json({ error: 'Too many tries — request a new code' });

      if (!sameSignature(pending.hash, hashCode(userId, pending, code))) {
        if (tries < MAX_TRIES) return res.status(400).json({ error: 'Incorrect code' });
        await updatePreferences(supabase, userId, (row) => (isStillWaiting(row) ? { alerts: withPending(row.alerts) } : null));
        return res.status(400).json({ error: 'Too many tries — request a new code' });
      }

      // Confirming turns alerts on, but not if they were paused after the code was requested.
      const saved = await updatePreferences(supabase, userId, (row) => (isStillWaiting(row) ? {
        phone: pending.phone,
        alerts: {
          ...withPending(row.alerts),
          paused: row.alerts.paused === true && !pending.paused,
          ...confirmation(userId, pending),
        },
      } : null));
      if (!saved) return res.status(400).json({ error: 'Code expired — request a new one' });

      await trySms(
        pending.phone,
        'LiftForecast: You\'re set to get session wind alerts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to cancel.'
      );

      return res.status(200).json({ verified: true });
    }

    if (action === 'remove') {
      await updatePreferences(supabase, userId, (row) => (
        row ? { phone: null, alerts: withoutConsent(row.alerts) } : null
      ));
      return res.status(200).json({ removed: true });
    }

    if (action === 'status') {
      const row = await readPreferences(supabase, userId);
      const alerts = row?.alerts || {};
      const pending = alerts.sms_pending;
      const codePending = isLive(pending) && pending.accepted === true;

      return res.status(200).json({
        phone: row?.phone || null,
        verified: !!confirmedPhone(row),
        codePending,
        pendingPhone: codePending ? pending.phone : null,
        paused: alerts.paused === true,
        quietStart: alerts.quietStart || DEFAULT_ALERTS.quietStart,
        quietEnd: alerts.quietEnd || DEFAULT_ALERTS.quietEnd,
        textingAvailable: isSmsConfigured(),
      });
    }

    return res.status(400).json({ error: 'Unknown action — use send-code, verify, remove, or status' });
  } catch (err) {
    console.error('[sms-verify]', err);
    return res.status(500).json({ error: err.message });
  }
}
