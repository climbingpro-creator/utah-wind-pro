/**
 * GET /api/cron/clear-codes
 *
 * Runs every 5 minutes. A confirmation code works for 10 minutes; if nobody
 * enters it, this deletes it and the phone number it was sent to.
 */
import { getSupabase } from '../lib/supabase.js';
import { isLive, updatePreferences, withPending } from '../lib/smsConsent.js';

const isExpired = (row) => !!row?.alerts?.sms_pending && !isLive(row.alerts.sms_pending);

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('user_preferences')
    .select('user_id, alerts')
    .not('alerts->sms_pending', 'is', null);
  if (error) {
    console.error('[clear-codes]', error.message);
    return res.status(500).json({ error: error.message });
  }

  const results = await Promise.allSettled(data.filter(isExpired).map(({ user_id: userId }) => (
    updatePreferences(supabase, userId, (row) => (isExpired(row) ? { alerts: withPending(row.alerts) } : null))
  )));
  const failed = results.filter(({ status }) => status === 'rejected');
  if (failed.length) console.error(`[clear-codes] ${failed.length} not cleared:`, failed[0].reason.message);
  return res.status(failed.length ? 500 : 200).json({ cleared: results.length - failed.length, failed: failed.length });
}
