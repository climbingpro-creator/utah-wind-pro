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
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { verifyAuth, getSupabase } from './lib/supabase.js';
import { clientIp, reserveCodeText } from './lib/codeLimit.js';
import { isSmsConfigured, trySms } from './lib/sendSessionAlert.js';
import {
  DEFAULT_ALERTS, confirmedPhone, readPreferences, toUsPhone, withoutConsent,
} from './lib/smsConsent.js';

const CODE_LIFE_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;

// Riders can read their own row directly, so the code itself is never stored.
function hashCode(userId, phone, code) {
  return createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(`${userId}|${phone}|${code}`)
    .digest('hex');
}

function isLive(pending) {
  return !!pending && Date.now() - new Date(pending.sent_at).getTime() < CODE_LIFE_MS;
}

function withPending(alerts, pending) {
  const { sms_pending: _old, sms_code: _code, sms_code_sent_at: _sentAt, ...rest } = alerts;
  return pending ? { ...rest, sms_pending: pending } : rest;
}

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

async function save(supabase, userId, fields) {
  const { error } = await supabase
    .from('user_preferences')
    .upsert({ user_id: userId, ...fields, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) throw new Error(error.message);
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

      const before = (await readPreferences(supabase, userId))?.alerts || DEFAULT_ALERTS;
      const place = await reserveCodeText({ purpose: 'session-alerts', accountId: userId, phone, ip: clientIp(req) });
      if (!place.allowed) return refuseCode(res, place);

      const code = String(randomInt(100000, 1000000));
      const pending = {
        phone,
        hash: hashCode(userId, phone, code),
        sent_at: new Date().toISOString(),
        attempts: 0,
        consent: body.consent,
        accepted: false,
      };
      await save(supabase, userId, { alerts: withPending(before, pending) });

      const smsResult = await trySms(
        phone,
        `LiftForecast verification code: ${code}\n\nReply STOP to opt out. Msg & data rates may apply.`
      );

      // A failed resend leaves an earlier code, which did go out, usable.
      await save(supabase, userId, {
        alerts: smsResult.success ? withPending(before, { ...pending, accepted: true }) : before,
      });

      return res.status(200).json({
        sent: smsResult.success,
        reason: smsResult.success ? 'code-sent' : (smsResult.reason || 'sms-failed'),
      });
    }

    if (action === 'verify') {
      const code = String(body?.code || '').trim();
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter 6-digit code' });

      const row = await readPreferences(supabase, userId);
      const pending = row?.alerts?.sms_pending;
      if (!isLive(pending)) return res.status(400).json({ error: 'Code expired — request a new one' });
      if (pending.attempts >= MAX_TRIES) {
        return res.status(400).json({ error: 'Too many tries — request a new code' });
      }

      // Count the try before checking it, and only if nobody else counted one
      // first, so parallel guesses can't share a try.
      const { data: counted, error: countError } = await supabase
        .from('user_preferences')
        .update({ alerts: withPending(row.alerts, { ...pending, attempts: pending.attempts + 1 }) })
        .eq('user_id', userId)
        .eq('alerts->sms_pending->>hash', pending.hash)
        .eq('alerts->sms_pending->>attempts', String(pending.attempts))
        .select('user_id');
      if (countError) throw new Error(countError.message);
      if (!counted?.length) return res.status(409).json({ error: 'Please try that code again' });

      const given = Buffer.from(hashCode(userId, pending.phone, code));
      if (!timingSafeEqual(given, Buffer.from(pending.hash))) {
        return res.status(400).json({ error: 'Incorrect code' });
      }

      await save(supabase, userId, {
        phone: pending.phone,
        alerts: {
          ...withPending(row.alerts),
          paused: false,
          sms_verified: true,
          sms_verified_at: new Date().toISOString(),
          sms_verified_phone: pending.phone,
          sms_consent_at: pending.sent_at,
          sms_consent_version: pending.consent,
        },
      });

      await trySms(
        pending.phone,
        'LiftForecast: You\'re set to get session wind alerts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to cancel.'
      );

      return res.status(200).json({ verified: true });
    }

    if (action === 'remove') {
      const row = await readPreferences(supabase, userId);
      if (row) await save(supabase, userId, { phone: null, alerts: withoutConsent(row.alerts) });
      return res.status(200).json({ removed: true });
    }

    if (action === 'status') {
      const row = await readPreferences(supabase, userId);
      const alerts = row?.alerts || {};
      const pending = alerts.sms_pending;
      const codePending = isLive(pending) && pending.accepted === true && pending.attempts < MAX_TRIES;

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
