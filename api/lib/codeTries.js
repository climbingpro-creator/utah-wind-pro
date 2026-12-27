/**
 * Counts guesses at a confirmation code. The count lives in Redis because a
 * signed-in user can write to their own user_preferences row and reset one kept
 * there. If Redis is missing, slow or down, the guess is refused.
 */
import { Redis } from '@upstash/redis';

const REDIS_TIMEOUT_MS = 3000;

const COUNT = `
local tries = redis.call('INCR', KEYS[1])
if tries == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return tries
`;

let redis = null;

/** For limits that must refuse when Redis can't answer: throws within 3 seconds. */
export function strictRedis() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis is not configured');
  // No retries: a retry could count one request twice.
  redis ||= new Redis({ url, token, retry: false, enableAutoPipelining: false, signal: () => AbortSignal.timeout(REDIS_TIMEOUT_MS) });
  return redis;
}

/** How many guesses this code has had, counting this one, or null if they can't be counted. */
export async function countTry(codeHash, lifeMs) {
  try {
    const tries = Number(await strictRedis().eval(COUNT, [`code-tries:${codeHash}`], [String(lifeMs)]));
    if (!(tries >= 1)) throw new Error('Unexpected reply from Redis');
    return tries;
  } catch (err) {
    // The Redis client puts the whole command in its message, so log only the kind of error.
    console.error('[code-tries] unavailable, refusing the code:', err.name);
    return null;
  }
}
