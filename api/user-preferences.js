/**
 * /api/user-preferences
 *
 * GET  — returns the authenticated user's preferences
 * POST — upserts preferences for the authenticated user
 *
 * Preferences stored in Supabase `user_preferences` table:
 *   user_id        UUID (FK → auth.users)
 *   default_lake   TEXT
 *   activities     TEXT[]    e.g. ['kiting','sailing']
 *   alerts         JSONB     { windThreshold, glassNotify, quietStart, quietEnd, paused, ... }
 *                            Saves merge into it, so one app can't erase the other's settings.
 *                            `sms_` keys are private; see lib/smsConsent.js.
 *   phone          TEXT      for SMS alerts. Confirmed only through /api/sms-verify
 *   units          TEXT      'imperial' | 'metric'
 *   updated_at     TIMESTAMPTZ
 */
import { verifyAuth, getSupabase } from './lib/supabase.js';
import {
  DEFAULT_ALERTS, onlyConsent, readPreferences, toUsPhone, withoutConsent,
} from './lib/smsConsent.js';

function detectAppFromOrigin(req) {
  const origin = req.headers.origin || req.headers.referer || '';
  if (/notwindy/i.test(origin)) return 'water';
  return 'wind';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Auth required for all preference operations
  const auth = await verifyAuth(req);
  if (auth.error) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const userId = auth.user.id;

  const app = req.query?.app || detectAppFromOrigin(req);

  try {
    if (req.method === 'GET') return await getPreferences(res, userId, app);
    if (req.method === 'POST') return await savePreferences(req, res, userId);
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[user-preferences]', err);
    return res.status(500).json({ error: 'Internal server error', message: err.message });
  }
}

async function getPreferences(res, userId, app) {
  const supabase = getSupabase();

  const [prefsResult, tierResult] = await Promise.all([
    supabase
      .from('user_preferences')
      .select('*')
      .eq('user_id', userId)
      .single(),
    getUserTier(supabase, userId, app),
  ]);

  if (prefsResult.error && prefsResult.error.code !== 'PGRST116') {
    return res.status(500).json({ error: prefsResult.error.message });
  }

  const prefs = prefsResult.data || {
    user_id: userId,
    default_lake: 'utah-lake-zigzag',
    activities: ['kiting'],
    alerts: DEFAULT_ALERTS,
    phone: null,
    units: 'imperial',
  };

  res.setHeader('Cache-Control', 'private, max-age=60');
  return res.status(200).json({ ...prefs, alerts: withoutConsent(prefs.alerts), tier: tierResult });
}

async function getUserTier(supabase, userId, app = 'wind') {
  try {
    let query = supabase
      .from('subscriptions')
      .select('tier, status, current_period_end, app')
      .eq('user_id', userId)
      .eq('status', 'active');

    const { data: rows } = await query;
    if (!rows?.length) return 'free';

    const match = rows.find(r => r.app === app) || rows.find(r => !r.app && app === 'wind');
    if (!match) return 'free';
    if (match.current_period_end && new Date(match.current_period_end) < new Date()) return 'free';
    return match.tier || 'free';
  } catch {
    return 'free';
  }
}

async function savePreferences(req, res, userId) {
  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

  // Whitelist allowed fields
  const allowed = ['default_lake', 'activities', 'units'];
  const update = { user_id: userId, updated_at: new Date().toISOString() };
  for (const key of allowed) {
    if (body[key] !== undefined) update[key] = body[key];
  }

  const supabase = getSupabase();

  if (body.alerts !== undefined || body.phone !== undefined) {
    const phone = toUsPhone(body.phone);
    if (body.phone && !phone) return res.status(400).json({ error: 'Valid US phone number required' });

    const row = await readPreferences(supabase, userId);
    const stored = row?.alerts || DEFAULT_ALERTS;
    const phoneChanged = body.phone !== undefined && phone !== (row?.phone ?? null);
    if (phoneChanged) update.phone = phone;

    update.alerts = {
      ...withoutConsent(stored),
      ...withoutConsent(body.alerts),
      ...(phoneChanged ? {} : onlyConsent(stored)),
    };
  }

  const { data, error } = await supabase
    .from('user_preferences')
    .upsert(update, { onConflict: 'user_id' })
    .select()
    .single();

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  return res.status(200).json({ ...data, alerts: withoutConsent(data.alerts) });
}
