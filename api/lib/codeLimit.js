/**
 * Limits texts that carry a confirmation code. Those are the only texts someone
 * can trigger to a number that hasn't agreed to anything.
 *
 * Call this right before sending a code, and nowhere else: alerts must never
 * depend on it. If Redis is missing, slow or down, the answer is no.
 */
import { createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { Redis } from '@upstash/redis';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REDIS_TIMEOUT_MS = 3000;

/**
 * Per phone and per IP count every purpose together, so one phone can't be
 * flooded through two features. The rest is per purpose, so using up one
 * feature's codes doesn't block the other.
 */
const PURPOSES = {
  'session-alerts': { account: 5, everyone: 100 },
  'emergency-contact': { account: 10, everyone: 100 },
};

function rulesFor({ purpose, accountId, phone, ip }) {
  const { account, everyone } = PURPOSES[purpose];
  return [
    { limit: 'phone-gap', who: phone, max: 1, windowMs: MINUTE },
    { limit: 'phone', who: phone, max: 3, windowMs: DAY },
    { limit: 'account', who: `${purpose}|${accountId}`, max: account, windowMs: DAY },
    { limit: 'ip', who: network(ip), max: 10, windowMs: HOUR },
    { limit: 'everyone', who: purpose, max: everyone, windowMs: DAY },
  ];
}

// One home or phone usually gets a whole IPv6 /64, so count that as one.
function network(ip) {
  if (!isIPv6(ip || '') || ip.includes('.')) return ip || 'unknown';
  const [head, tail = ''] = ip.split('%')[0].split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...start, ...Array(8 - start.length - end.length).fill('0'), ...end] : start;
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':');
}

/** The caller's IP. Vercel overwrites this header, so a client can't fake it. */
export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
}

// Phone numbers and IPs are personal data, so only a keyed hash reaches Redis.
// Each place is its own key, so it expires on time even if more requests follow.
function keysFor({ limit, who, max }) {
  const hash = createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY).update(`${limit}|${who}`).digest('hex');
  return Array.from({ length: max }, (_, place) => `code-limit:${limit}:${hash}:${place}`);
}

// Runs as one step in Redis, so requests at the same moment can't share a place.
// A refused request takes no place in any limit.
// KEYS: every place of every limit, in order. ARGV: max and window for each limit.
// Returns { blocking limit, milliseconds until it frees up }.
const RESERVE = `
local blocking, wait, first, free = 0, 0, 1, {}
for i = 1, #ARGV / 2 do
  local max, soonest = tonumber(ARGV[i * 2 - 1]), nil
  for k = first, first + max - 1 do
    local left = redis.call('PTTL', KEYS[k])
    if left < 0 then free[i] = KEYS[k] break end
    if not soonest or left < soonest then soonest = left end
  end
  if not free[i] and soonest >= wait then blocking, wait = i, soonest end
  first = first + max
end
if blocking == 0 then
  for i, key in ipairs(free) do redis.call('SET', key, 1, 'PX', ARGV[i * 2]) end
end
return { blocking, wait }
`;

let redis = null;

function getRedis() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis is not configured');
  // No retries: a retry could count one request twice.
  redis ||= new Redis({ url, token, retry: false, enableAutoPipelining: false, signal: () => AbortSignal.timeout(REDIS_TIMEOUT_MS) });
  return redis;
}

/**
 * Take a place for one code text. A place stays used even if the send fails,
 * because a text can go out without us hearing back.
 *
 * @param {object} request
 * @param {'session-alerts'|'emergency-contact'} request.purpose
 * @param {string} request.accountId - signed-in user, or the rider who sent the invitation
 * @param {string} request.phone     - E.164, already checked
 * @param {string|null} request.ip   - from clientIp(req)
 * @returns {Promise<{ allowed: true } | { allowed: false, limit: string, retryAt: string|null }>}
 *   `retryAt` is an ISO time, or null when the limiter itself is down (`limit` is 'unavailable').
 */
export async function reserveCodeText(request) {
  const rules = rulesFor(request);
  try {
    const reply = await getRedis().eval(
      RESERVE,
      rules.flatMap(keysFor),
      rules.flatMap(({ max, windowMs }) => [String(max), String(windowMs)]),
    );
    const [blocking, wait] = Array.isArray(reply) ? reply.map(Number) : [];
    if (blocking === 0) return { allowed: true };
    if (!rules[blocking - 1] || !(wait >= 0)) throw new Error('Unexpected reply from Redis');

    const { limit } = rules[blocking - 1];
    if (limit === 'everyone') console.error(`[code-limit] daily cap reached for ${request.purpose}`);
    return { allowed: false, limit, retryAt: new Date(Date.now() + wait).toISOString() };
  } catch (err) {
    // The Redis client puts the whole command in its message, so log only the kind of error.
    console.error('[code-limit] unavailable, refusing codes:', err.name);
    return { allowed: false, limit: 'unavailable', retryAt: null };
  }
}
