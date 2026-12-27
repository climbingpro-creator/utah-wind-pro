/**
 * POST /api/watch-pair   (called by the Garmin watch app)
 *
 *   { action: "start", device: "<full device ID>" }
 *       → { token, code, expires_in }  The token works only after pairing.
 *   { action: "status" }  with  Authorization: Bearer <token>
 *       → { state: "waiting" | "paired" | "unknown", contacts, reason, opted_out }
 *       reason says why an alert can't reach anyone: "no_contacts" or
 *       "texting_not_set_up". Null when it can. opted_out counts contacts who
 *       opted out of texts, and is left out when there are none.
 *
 * The rider finishes pairing by entering the code on the website, which calls
 * /api/garmin-link.
 */
import { checkRateLimit } from './lib/redis.js';
import { countContacts, textingConfigured } from './lib/emergencyTexts.js';
import { lookupWatch, startPairing, PAIR_MINUTES } from './lib/watchTokens.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    if (body?.action === 'start') {
      const { device } = body;
      if (typeof device !== 'string' || device.length < 4 || device.length > 128) {
        return res.status(400).json({ error: 'device is required' });
      }
      const ip = (req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
      const { limited } = await checkRateLimit(`pair-start:${ip}`, { max: 10, window: '10 m' });
      if (limited) return res.status(429).json({ error: 'Too many pairing attempts. Try again in 10 minutes.' });

      const { token, code, error } = await startPairing(device);
      if (error) {
        console.error('[watch-pair] start failed:', error.message);
        return res.status(503).json({ error: 'Could not start pairing' });
      }
      return res.status(200).json({ token, code, expires_in: PAIR_MINUTES * 60 });
    }

    if (body?.action === 'status') {
      const watch = await lookupWatch(req);
      if (watch.error) {
        console.error('[watch-pair] status failed:', watch.error.message);
        return res.status(503).json({ error: 'Could not check this watch' });
      }
      if (watch.state !== 'paired') return res.status(200).json({ state: watch.state });
      const { active: contacts, optedOut } = await countContacts(watch.userId);
      const reason = !textingConfigured() ? 'texting_not_set_up' : contacts === 0 ? 'no_contacts' : null;
      return res.status(200).json({ state: 'paired', contacts, reason, ...(optedOut && { opted_out: optedOut }) });
    }

    return res.status(400).json({ error: 'action must be start or status' });
  } catch (err) {
    console.error('[watch-pair]', err.message);
    return res.status(500).json({ error: 'Pairing failed' });
  }
}
