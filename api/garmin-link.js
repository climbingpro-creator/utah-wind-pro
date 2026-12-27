/**
 * POST /api/garmin-link
 *   { pair_code, device_name? }  Pair the watch showing this code
 *   { action: "list" }           The rider's watches
 * DELETE /api/garmin-link  { device_id }  Unlink a watch and cancel its token
 *
 * Requires: Supabase JWT in Authorization header
 *
 * Riders never type a device ID. The watch shows only part of it, so typed IDs
 * never matched, and anyone who knew an ID could claim someone else's watch.
 */
import { createClient } from '@supabase/supabase-js';
import { checkRateLimit } from './lib/redis.js';
import { claimCode } from './lib/watchTokens.js';

let _supabase = null;
function getSupabase() {
  if (!_supabase) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('Supabase env vars not configured');
    _supabase = createClient(url, key);
  }
  return _supabase;
}

/**
 * Links the watch's session uploads to the rider.
 * Returns false when another account already holds this device ID.
 */
async function linkSessions(userId, deviceId, deviceName) {
  const supabase = getSupabase();
  const { data: existing, error } = await supabase
    .from('garmin_devices').select('user_id').eq('device_id', deviceId).maybeSingle();
  if (error) throw new Error(error.message);
  if (existing && existing.user_id !== userId) return false;

  const row = { device_name: deviceName, linked_at: new Date().toISOString() };
  const { error: saveError } = existing
    ? await supabase.from('garmin_devices').update(row).eq('device_id', deviceId).eq('user_id', userId)
    : await supabase.from('garmin_devices').insert({ ...row, user_id: userId, device_id: deviceId });
  if (saveError) throw new Error(saveError.message);
  return true;
}

async function listWatches(userId) {
  const supabase = getSupabase();
  const [links, tokens] = await Promise.all([
    supabase.from('garmin_devices').select('device_id, device_name, linked_at').eq('user_id', userId),
    supabase.from('watch_tokens').select('device_id, paired_at').eq('user_id', userId),
  ]);
  if (links.error || tokens.error) throw new Error((links.error || tokens.error).message);

  const watches = new Map(links.data.map((d) => [d.device_id, { ...d, alerts_paired: false }]));
  for (const t of tokens.data) {
    const watch = watches.get(t.device_id) || { device_id: t.device_id, device_name: 'Garmin Watch', linked_at: t.paired_at };
    watches.set(t.device_id, { ...watch, alerts_paired: true });
  }
  return [...watches.values()];
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing auth token' });
    }

    const token = authHeader.slice(7);
    const { data: { user }, error: authErr } = await getSupabase().auth.getUser(token);
    if (authErr || !user) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    if (req.method === 'POST' && body?.action === 'list') {
      return res.status(200).json({ devices: await listWatches(user.id) });
    }

    if (req.method === 'POST') {
      if (!body?.pair_code) {
        return res.status(400).json({ error: 'Enter the pairing code shown on your watch. If your watch shows an ID instead, update the watch app first.' });
      }
      const { limited } = await checkRateLimit(`pair-claim:${user.id}`, { max: 10, window: '10 m' });
      if (limited) return res.status(429).json({ error: 'Too many attempts. Wait 10 minutes and try again.' });

      const claim = await claimCode(body.pair_code, user.id);
      if (claim.invalid) {
        return res.status(400).json({ error: 'That code is wrong or has expired. Get a new code on your watch.' });
      }
      if (claim.error) throw new Error(claim.error.message);

      const deviceName = String(body.device_name || 'Garmin Watch').slice(0, 60);
      let sessionsLinked = false;
      try {
        sessionsLinked = await linkSessions(user.id, claim.deviceId, deviceName);
      } catch (err) {
        // The watch is paired at this point, so don't report the pairing as failed.
        console.error('[garmin-link] session link failed:', err.message);
      }
      return res.status(200).json({
        linked: true,
        device_id: claim.deviceId,
        device_name: deviceName,
        sessions_linked: sessionsLinked,
        message: sessionsLinked
          ? 'Watch paired.'
          : 'Watch paired, but its sessions are not linked to you. Another account may have this watch: unlink it there, then pair again.',
      });
    }

    if (req.method === 'DELETE') {
      const deviceId = body?.device_id;
      if (!deviceId || typeof deviceId !== 'string') {
        return res.status(400).json({ error: 'device_id required' });
      }
      // Token first: a failure must not leave an unlinked watch able to send alerts.
      for (const table of ['watch_tokens', 'garmin_devices']) {
        const { error } = await getSupabase().from(table).delete().match({ user_id: user.id, device_id: deviceId });
        if (error) {
          console.error(`[garmin-link] ${table} delete error:`, error.message);
          return res.status(500).json({ error: 'Failed to unlink device' });
        }
      }
      return res.status(200).json({ linked: false, device_id: deviceId });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[garmin-link] unhandled error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
