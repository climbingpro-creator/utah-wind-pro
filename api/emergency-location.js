/**
 * POST /api/emergency-location
 *
 * Called by EmergencyView.mc on the Garmin watch.
 * Body: { lat, lon, ts, type, msg }
 * Requires a paired watch's token (see watch-pair.js) or a website login.
 *
 * Replies 200 with status "armed_and_sent" only when a contact's text was
 * accepted. The watch shows "LOCATION SENT" on that reply and "NOT SENT - CALL
 * 911" on anything else, so never return it for a partial or assumed success.
 *
 * Rider contacts don't exist yet, so nobody can be notified and every valid
 * alert is stored and answered with 409.
 */
import { getSupabase } from './lib/supabase.js';
import { checkRateLimit } from './lib/redis.js';
import { verifyRider } from './lib/watchTokens.js';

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
    if (!isValidPosition(body?.lat, body?.lon)) {
      return res.status(400).json({ error: 'A valid lat and lon are required' });
    }

    const { limited } = await checkRateLimit(`alert:${rider.userId}`, { max: 30, window: '10 m' });
    if (limited) return res.status(429).json({ error: 'Too many alerts' });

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

    return res.status(409).json({
      status: 'not_sent',
      reason: 'no_contacts',
      stored: !dbErr,
      contacts_accepted: 0,
      contacts_total: 0,
    });
  } catch (err) {
    console.error('[emergency]', err.message);
    return res.status(500).json({ error: 'Alert failed' });
  }
}
