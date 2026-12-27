/**
 * POST /api/emergency-contacts
 *
 * Signed-in rider:   { action: "list" | "name" | "invite" | "remove", ... }
 * Friend, no login:  { action: "view" | "agree" | "confirm", token, ... }
 *
 * The rider never gives us a friend's number. The friend opens the rider's
 * link and agrees to texts first; nothing is sent before that.
 */
import { verifyAuth } from './lib/supabase.js';
import { checkRateLimit } from './lib/redis.js';
import { textingConfigured } from './lib/emergencyTexts.js';
import {
  agree, confirmCode, invite, listContacts, removeContact, saveRiderName, scramble, viewInvite,
} from './lib/emergencyContacts.js';

const NO_TEXTING = { status: 503, error: "Text messages aren't set up yet, so contacts can't join." };

const RIDER = {
  list: async (userId) => ({ ...await listContacts(userId), texting_ready: textingConfigured() }),
  name: (userId, body) => saveRiderName(userId, body.name),
  invite: (userId) => (textingConfigured() ? invite(userId) : NO_TEXTING),
  remove: (userId, body) => removeContact(userId, body.id),
};
const FRIEND = {
  view: (body) => viewInvite(body.token),
  agree: (body) => (textingConfigured() ? agree(body.token, body) : NO_TEXTING),
  confirm: (body) => confirmCode(body.token, body.code),
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) || {};
    let result;

    if (Object.hasOwn(FRIEND, body.action)) {
      const ip = (req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
      const { limited } = await checkRateLimit(`contact-join:${scramble(`ip|${ip}`)}`, { max: 30, window: '10 m' });
      result = limited ? { status: 429, error: 'Too many tries. Wait 10 minutes.' } : await FRIEND[body.action](body);
    } else if (Object.hasOwn(RIDER, body.action)) {
      const auth = await verifyAuth(req);
      result = auth.error ? { status: 401, error: 'Sign in first.' } : await RIDER[body.action](auth.user.id, body);
    } else {
      result = { status: 400, error: 'Unknown action' };
    }

    return result.error
      ? res.status(result.status).json({ error: result.error })
      : res.status(200).json(result);
  } catch (err) {
    console.error('[emergency-contacts]', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
