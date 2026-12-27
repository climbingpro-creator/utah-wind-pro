/**
 * POST /api/emergency-location
 *
 * Called by EmergencyView.mc on the Garmin watch.
 * Body: { lat, lon, fix, fix_age, ts, type, msg }
 * Requires a paired watch's token (see watch-pair.js) or a website login.
 *
 * Replies 200 with status "armed_and_sent" only when a contact's text was
 * accepted. The watch shows "LOCATION SENT" on that reply and "NOT SENT - CALL
 * 911" on anything else, so never return it for a partial or assumed success.
 *
 * type "KITE_EMERGENCY_CANCEL" tells contacts the rider stopped the alert.
 * fix_age is the whole seconds since the watch got this position from a valid
 * GPS fix. Without a usable one the text says the position may be old, even when
 * fix is true. It never stops an alert.
 */
import { getSupabase } from './lib/supabase.js';
import { checkRateLimit } from './lib/redis.js';
import { verifyRider } from './lib/watchTokens.js';
import {
  alertText, cancelText, riderNameForText, textCancelled, textContacts, textingConfigured,
} from './lib/emergencyTexts.js';

const ALLOWED_ORIGINS = [
  'https://utahwindfinder.com',
  'https://liftforecast.com',
  'https://notwindy.com',
  'https://www.notwindy.com',
  'https://utah-wind-pro.vercel.app',
  'https://utah-water-glass.vercel.app',
];

function setCorsHeaders(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin) || origin.startsWith('http://localhost:')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

function isValidPosition(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon)
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    && !(lat === 0 && lon === 0); // what the watch holds before its first GPS fix
}

const MAX_FIX_AGE = 86_400;
const fixTime = (age) => (Number.isInteger(age) && age >= 0 && age <= MAX_FIX_AGE ? new Date(Date.now() - age * 1000) : null);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const rider = await verifyRider(req);
    if (rider.error) return res.status(rider.status).json({ error: rider.error });

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const cancelled = body?.type === 'KITE_EMERGENCY_CANCEL';
    if (!cancelled && !isValidPosition(body?.lat, body?.lon)) {
      return res.status(400).json({ error: 'A valid lat and lon are required' });
    }

    const { limited } = await checkRateLimit(`alert:${rider.userId}`, { max: 30, window: '10 m', timeoutMs: 1000 });
    if (limited) return res.status(429).json({ error: 'Too many alerts' });

    if (cancelled) {
      if (!textingConfigured()) return res.status(503).json({ status: 'not_sent', reason: 'texting_not_set_up' });
      const { told, notified } = await textCancelled(rider.userId, cancelText({ rider: await riderNameForText(rider.userId) }));
      const ok = notified === told;
      return res.status(ok ? 200 : 502).json({ status: ok ? 'cancelled' : 'not_sent', contacts_told: notified, contacts_total: told });
    }

    const { error: dbErr } = await getSupabase()
      .from('emergency_alerts')
      .insert({
        user_id:    rider.userId,
        device_id:  rider.deviceId,
        latitude:   body.lat,
        longitude:  body.lon,
        alert_type: text(body.type, 40) || 'KITE_EMERGENCY',
        message:    text(body.msg, 200),
      });
    if (dbErr) console.error('[emergency] DB error:', dbErr.message);

    const answer = (code, status, reason, { accepted = 0, total = 0, unanswered = 0, optedOut = 0 } = {}) => res.status(code).json({
      status, ...(reason && { reason }), stored: !dbErr, contacts_accepted: accepted, contacts_total: total,
      ...(unanswered && { contacts_unanswered: unanswered }), ...(optedOut && { contacts_opted_out: optedOut }),
    });
    if (!textingConfigured()) return answer(503, 'not_sent', 'texting_not_set_up');

    const counts = await textContacts(rider.userId, alertText({
      rider: await riderNameForText(rider.userId),
      lat: body.lat,
      lon: body.lon,
      fixAt: fixTime(body.fix_age),
      isUpdate: body.type === 'KITE_EMERGENCY_UPDATE',
    }));
    if (counts.active === 0) return answer(409, 'not_sent', 'no_contacts', counts);
    if (counts.accepted === 0) return answer(502, 'not_sent', counts.unanswered ? 'texts_unanswered' : 'texts_not_accepted', counts);
    return answer(200, 'armed_and_sent', null, counts);
  } catch (err) {
    console.error('[emergency]', err.message);
    return res.status(500).json({ error: 'Alert failed' });
  }
}
