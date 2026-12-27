/**
 * Watch pairing tokens.
 *
 * The watch gets a random token and a short code. The token does nothing until
 * a signed-in rider enters the code on the website. Only the token's hash is
 * stored, so a database leak doesn't expose working tokens.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { getSupabase, verifyAuth } from './supabase.js';

const TOKEN_PREFIX = 'wt_';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1: they look alike on a watch
const CODE_LENGTH = 8;
export const PAIR_MINUTES = 10;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export function normalizeCode(input) {
  return typeof input === 'string' ? input.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
}

/** Creates an unpaired token. Returns { token, code }, or { error }. */
export async function startPairing(deviceId) {
  const supabase = getSupabase();
  const now = new Date();
  await supabase.from('watch_tokens').delete().is('user_id', null).lt('pair_expires_at', now.toISOString());

  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  const { error } = await supabase.from('watch_tokens').insert({
    token_hash: hashToken(token),
    device_id: deviceId,
    pair_code: code,
    pair_expires_at: new Date(now.getTime() + PAIR_MINUTES * 60_000).toISOString(),
  });
  return error ? { error } : { token, code };
}

/** Uses a code once. Returns { deviceId }, { invalid: true } or { error }. */
export async function claimCode(input, userId) {
  const code = normalizeCode(input);
  if (code.length !== CODE_LENGTH) return { invalid: true };

  const supabase = getSupabase();
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('watch_tokens')
    .update({ user_id: userId, paired_at: now, pair_code: null, pair_expires_at: null })
    .eq('pair_code', code)
    .is('user_id', null)
    .gt('pair_expires_at', now)
    .select('id, device_id');
  if (error) return { error };
  if (!data.length) return { invalid: true };

  const { id, device_id: deviceId } = data[0];
  const { error: cleanupError } = await supabase
    .from('watch_tokens').delete().eq('user_id', userId).eq('device_id', deviceId).neq('id', id);
  if (cleanupError) console.error('[watch-pair] old token cleanup failed:', cleanupError.message);
  return { deviceId };
}

function watchToken(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return token.startsWith(TOKEN_PREFIX) ? token : null;
}

/** Returns { state: 'paired' | 'waiting' | 'unknown', userId, deviceId }, or { error }. */
export async function lookupWatch(req) {
  const token = watchToken(req);
  if (!token) return { state: 'unknown' };
  const { data, error } = await getSupabase()
    .from('watch_tokens')
    .select('user_id, device_id, pair_expires_at')
    .eq('token_hash', hashToken(token))
    .maybeSingle();
  if (error) return { error };
  if (!data) return { state: 'unknown' };
  if (data.user_id) return { state: 'paired', userId: data.user_id, deviceId: data.device_id };
  return { state: new Date(data.pair_expires_at) > new Date() ? 'waiting' : 'unknown' };
}

/**
 * Accepts a paired watch or a website login.
 * Returns { userId, deviceId } or { error, status }.
 */
export async function verifyRider(req) {
  if (!watchToken(req)) {
    const auth = await verifyAuth(req);
    return auth.error
      ? { error: auth.error, status: auth.status || 401 }
      : { userId: auth.user.id, deviceId: null };
  }
  const watch = await lookupWatch(req);
  if (watch.error) {
    console.error('[watch-pair] token lookup failed:', watch.error.message);
    return { error: 'Could not check this watch', status: 503 };
  }
  return watch.state === 'paired'
    ? { userId: watch.userId, deviceId: watch.deviceId }
    : { error: 'Watch is not paired', status: 401 };
}
