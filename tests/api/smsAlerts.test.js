// Runs the real handlers and the real Supabase client. Every network call is
// answered below, and an unknown address fails the test, so no text is sent.
import { readFileSync } from 'node:fs';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key', INTERNAL_API_KEY: 'internal',
    UPSTASH_REDIS_REST_URL: 'http://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test',
    VAPID_PUBLIC_KEY: 'test', VAPID_PRIVATE_KEY: 'test',
  });
  for (const key of ['QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY']) delete process.env[key];
});

const pushes = vi.hoisted(() => []);
vi.mock('web-push', () => ({
  default: { setVapidDetails() {}, async sendNotification(_sub, payload) { pushes.push(JSON.parse(payload)); } },
}));

const { default: smsVerify } = await import('../../api/sms-verify.js');
const { default: preferences } = await import('../../api/user-preferences.js');
const { default: sessionAlerts } = await import('../../api/internal/4-session-alerts.js');

// A separate name so this file still loads on code without the job.
const clearCodesPath = new URL('../../api/cron/clear-codes.js', import.meta.url).href;
const clearCodes = await import(/* @vite-ignore */ clearCodesPath).then(m => m.default, () => null);

const NOON = new Date('2026-12-27T19:00:00Z'); // 12:00 PM Mountain
const ELEVEN_PM = new Date('2026-12-28T06:00:00Z'); // 11:00 PM Mountain, 6 AM UTC
const SUMMER_NIGHT = new Date('2026-07-02T04:30:00Z'); // 10:30 PM Mountain, daylight time
const SUMMER_MORNING = new Date('2026-07-02T13:00:00Z'); // 7:00 AM Mountain, daylight time
const PHONE = '+18015550100';
const FRIEND = '+18015550199';
const NEXT_PHONE = '+18015550111';
const MINUTE = 60 * 1000;
const DEFAULTS = { windThreshold: 12, quietStart: '22:00', quietEnd: '07:00' };
// What a signed-in user could write to their own row to look confirmed.
const claimed = (phone = PHONE) => ({
  sms_verified: true, sms_verified_at: '2026-12-27T18:00:00.000Z', sms_verified_phone: phone,
});

let row; // u1's user_preferences row
let others; // everyone else's, by user id
let alert; // u1's session alert
let otherAlerts;
let onRead; // runs after each read of a settings row, if set
let redisDown; // answers for Redis when it is asked to count, if set
let pushSubs;
let texts;
let twilio;
let failDb;
let stages; // later pipeline stages started, with the time
const redis = new RedisMock(); // runs the real scripts

const useTwilio = (on) => {
  const values = { TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'test', TWILIO_FROM_NUMBER: '+18005550100' };
  for (const [key, value] of Object.entries(values)) {
    if (on) process.env[key] = value; else delete process.env[key];
  }
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function matches(record, params) {
  return [...params].every(([key, filter]) => {
    const value = key.split(/->>?/).reduce((v, k) => v?.[k], record);
    if (filter === 'not.is.null') return value != null;
    return !filter.startsWith('eq.') || String(value) === filter.slice(3);
  });
}

const columns = (record, select) => (!select || select === '*' ? record
  : Object.fromEntries(select.split(',').map(name => [name, record[name]])));

function settings(method, url, body, single) {
  if (failDb) return json({ message: 'db down' }, 500);
  if (method === 'POST') {
    const id = body.user_id;
    const existing = id === 'u1' ? row : others[id];
    if (existing && !url.searchParams.has('on_conflict')) return json({ code: '23505', message: 'duplicate key' }, 409);
    const next = { ...(existing || { alerts: DEFAULTS, phone: null }), ...body };
    if (id === 'u1') row = next; else others[id] = next;
    return json(single ? next : [next], 201);
  }
  const all = [row, ...Object.values(others)].filter(Boolean);
  for (const record of all) record.updated_at ??= NOON.toISOString();
  const found = all.filter(record => matches(record, url.searchParams));
  if (method === 'PATCH') for (const record of found) Object.assign(record, body);
  if (single && !found.length) return json({ code: 'PGRST116', message: 'no rows' }, 406);
  const reply = found.map(record => columns(record, url.searchParams.get('select')));
  const response = json(single ? reply[0] : reply);
  if (method === 'GET') onRead?.();
  return response;
}

function database(table, method, url, body, single) {
  const alerts = [alert, ...otherAlerts].filter(Boolean);
  if (table === 'session_alerts') {
    if (method === 'PATCH') Object.assign(alerts.find(a => matches(a, url.searchParams)), body);
    return json(alerts);
  }
  if (table === 'subscriptions') return json(alerts.map(a => ({ user_id: a.user_id, tier: 'pro', status: 'active' })));
  if (table === 'push_subscriptions') return json(pushSubs);
  return settings(method, url, body, single);
}

beforeEach(async () => {
  await redis.flushall();
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  row = null;
  others = {};
  otherAlerts = [];
  onRead = null;
  redisDown = null;
  alert = { id: 1, user_id: 'u1', spot_id: 'utah-lake-zigzag', discipline: 'kiting', min_wind_mph: 10, enabled: true };
  pushSubs = [];
  pushes.length = 0;
  texts = [];
  stages = [];
  twilio = () => json({ sid: 'SM1', status: 'queued' }, 201);
  failDb = false;
  useTwilio(true);
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? input);
    const method = init.method || 'GET';
    if (url.host === 'api.twilio.com') {
      const text = Object.fromEntries(new URLSearchParams(init.body));
      texts.push(text);
      return twilio(text, init);
    }
    if (url.pathname === '/auth/v1/user') {
      return json({ id: new Headers(init.headers).get('authorization').replace('Bearer ', ''), aud: 'authenticated' });
    }
    if (url.host === 'db.test') {
      const single = String(new Headers(init.headers).get('accept')).includes('vnd.pgrst.object');
      return database(url.pathname.split('/').pop(), method, url, init.body && JSON.parse(init.body), single);
    }
    if (url.host === 'redis.test' && JSON.parse(init.body)[0] === 'eval') {
      if (redisDown) return redisDown(init);
      const [, script, count, ...args] = JSON.parse(init.body);
      return json({ result: await redis.eval(script, count, ...args) });
    }
    if (url.host === 'redis.test') {
      const hourly = Array.from({ length: 5 }, (_, i) => ({ time: new Date(Date.now() + i * 3600000).toISOString(), speed: 18, dir: 'S', text: 'Sunny' }));
      return json({ result: JSON.stringify({ grids: { 'utah-lake': { hourly } } }) });
    }
    if (url.pathname.startsWith('/api/internal/')) {
      stages.push({ path: url.pathname, at: Date.now() });
      return json({});
    }
    throw new Error(`unexpected call to ${url}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function call(handler, body, { method = 'POST', headers = { authorization: 'Bearer u1' } } = {}) {
  const res = {
    headers: {}, setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(reply) { this.body = structuredClone(reply); return this; }, end() { return this; },
  };
  await handler({ method, headers, body, query: {} }, res);
  return res;
}
const as = (user) => ({ headers: { authorization: `Bearer ${user}` } });
const sendCode = (phone = PHONE, { user = 'u1', ip = '203.0.113.1', headers = {} } = {}) => call(
  smsVerify, { action: 'send-code', phone, consent: '2026-12-27' },
  { headers: { authorization: `Bearer ${user}`, 'x-forwarded-for': ip, ...headers } },
);
const number = (i) => `+1801555${String(1000 + i)}`;
const crowd = (count, request) => Promise.all(Array.from({ length: count }, (_, i) => sendCode(...request(i))));
const verify = (code, user = 'u1') => call(smsVerify, { action: 'verify', code }, as(user));
const remove = () => call(smsVerify, { action: 'remove' });
const save = (body) => call(preferences, body);
const status = async () => (await call(smsVerify, { action: 'status' })).body;
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const codeIn = (text) => text.Body.match(/\d{6}/)[0];
const wrongFor = (code) => (code === '111111' ? '222222' : '111111');
const runAlerts = () => call(sessionAlerts, {}, { headers: { 'x-internal-key': 'internal' } });
const pushTo = (user) => ({ user_id: user, endpoint: 'https://push.test', p256dh: 'k', auth_key: 'k' });
const withPush = () => { pushSubs = [pushTo('u1')]; };

/** Confirm a number the way a person does, then add any other settings. */
async function signUp(phone = PHONE, alerts = {}, user = 'u1') {
  await sendCode(phone, { user });
  expect((await verify(codeIn(texts.at(-1)), user)).body).toEqual({ verified: true });
  const saved = user === 'u1' ? row : others[user];
  saved.alerts = { ...saved.alerts, ...alerts };
  texts = [];
  await redis.flushall(); // so signing up uses none of the code limits
}

describe('session alerts', () => {
  it('texts a confirmed number, with opt-out wording, in one text segment', async () => {
    await signUp();
    await runAlerts();
    expect(texts).toHaveLength(1);
    expect(texts[0].To).toBe(PHONE);
    expect(texts[0].Body).toContain('Reply STOP to opt out.');
    expect(texts[0].Body).toMatch(/^[\x20-\x7e]{1,160}$/);
    expect(alert.last_notified_at).toBeTruthy();
  });

  it.each([
    ['was never confirmed', () => { row = { user_id: 'u1', phone: PHONE, alerts: DEFAULTS }; }],
    ['was confirmed before the number was recorded', () => { row = { user_id: 'u1', phone: PHONE, alerts: { sms_verified: true } }; }],
    ['replaced the confirmed one', async () => { await signUp(FRIEND); row.phone = PHONE; }],
  ])('does not text a number that %s, and uses push', async (_name, arrange) => {
    await arrange();
    withPush();
    await runAlerts();
    expect(texts).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].body).not.toContain('STOP');
  });

  it.each([
    ['during the saved quiet hours', { quietStart: '21:00', quietEnd: '07:00' }, ELEVEN_PM],
    ['during quiet hours that do not cross midnight', { quietStart: '11:00', quietEnd: '13:00' }, NOON],
    ['during the default quiet hours when none are saved', { quietStart: undefined, quietEnd: undefined }, ELEVEN_PM],
    ['while paused', { paused: true }, NOON],
    ['during the default quiet hours in summer', {}, SUMMER_NIGHT],
  ])('holds the text and the push %s', async (_name, changes, now) => {
    await signUp(PHONE, changes);
    vi.setSystemTime(now);
    withPush();
    await runAlerts();
    expect(texts).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(alert.last_notified_at).toBeUndefined();
  });

  it.each([
    ['winter', new Date('2026-12-28T14:00:00Z')], // 7:00 AM Mountain
    ['summer', SUMMER_MORNING],
  ])('sends again once quiet hours end in %s', async (_name, now) => {
    await signUp();
    vi.setSystemTime(now);
    await runAlerts();
    expect(texts).toHaveLength(1);
  });

  it('uses the default quiet hours for a rider who has never saved a setting', async () => {
    withPush();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z')); // 3:00 AM Mountain
    await runAlerts();
    expect(pushes).toHaveLength(0);
    vi.setSystemTime(NOON);
    await runAlerts();
    expect(pushes).toHaveLength(1);
  });

  it('sends nothing when the settings cannot be read', async () => {
    await signUp(PHONE, { paused: true });
    withPush();
    failDb = true;
    expect((await runAlerts()).code).toBe(500);
    expect(texts.length + pushes.length).toBe(0);
  });

  it('falls back to push when Twilio refuses the text', async () => {
    await signUp();
    withPush();
    twilio = () => json({ code: 21610 }, 400);
    await runAlerts();
    expect(pushes).toHaveLength(1);
  });

  describe('when Twilio does not answer', () => {
    const hang = (_text, { signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason)); // without a limit, hangs until the test times out
    });
    const others5 = ['u2', 'u3', 'u4', 'u5', 'u6'];

    beforeEach(async () => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms / 100));
      await signUp();
      for (const [i, user] of others5.entries()) {
        await signUp(`+1801555020${i}`, {}, user);
        otherAlerts.push({ ...alert, id: i + 2, user_id: user });
      }
    });

    it('still texts everyone after one hung text', async () => {
      twilio = (text, init) => (text.To === PHONE ? hang(text, init) : json({}, 201));
      await runAlerts();
      expect(texts.map(t => t.To)).toEqual([PHONE, ...others5.map(user => others[user].phone)]);
      expect(otherAlerts.every(a => a.last_notified_at)).toBe(true);
    });

    it('texts a rider with no push device once, not on every run', async () => {
      otherAlerts = [];
      twilio = hang;
      for (let i = 0; i < 4; i++) { await runAlerts(); later(15 * MINUTE); }
      expect(texts).toHaveLength(1);
    });

    it('stops waiting after 3 hung texts, and pushes to everyone', async () => {
      twilio = hang;
      pushSubs = ['u1', ...others5].map(pushTo);
      await runAlerts();
      expect(texts).toHaveLength(3);
      expect(pushes).toHaveLength(6);
      later(15 * MINUTE);
      await runAlerts();
      expect(texts).toHaveLength(3);
      expect(pushes).toHaveLength(6);
    });

    it('texts the riders with no push device that it did not reach on the next run', async () => {
      twilio = hang;
      await runAlerts();
      twilio = () => json({}, 201);
      later(15 * MINUTE);
      await runAlerts();
      expect(texts.map(t => t.To)).toEqual([PHONE, ...others5.map(user => others[user].phone)]);
    });

    it('keeps texting when texts are refused rather than hung', async () => {
      twilio = () => json({ code: 21211 }, 400);
      await runAlerts();
      expect(texts).toHaveLength(6);
    });

    it('waits 8 seconds', async () => {
      await runAlerts();
      expect(AbortSignal.timeout).toHaveBeenCalledWith(8000);
    });

    it('does not say a code was sent', async () => {
      twilio = hang;
      expect((await sendCode(NEXT_PHONE)).body).toMatchObject({ sent: false });
      expect(await status()).toMatchObject({ phone: PHONE, verified: true, codePending: false });
      expect(JSON.stringify(row)).not.toContain(NEXT_PHONE);
    });
  });
});

describe('a text that failed', () => {
  const failure = (code) => () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); };
  const cutOff = (code) => () => new Response(new ReadableStream({ start: c => c.error(new Error('cut off')) }), { status: code });

  it.each([
    ['a gateway answers 502', 1, () => json({}, 502)],
    ['a gateway answers 504', 1, () => json({}, 504)],
    ['a 502 is cut off', 1, cutOff(502)],
    ['the connection drops', 1, failure('ECONNRESET')],
    ['Twilio refuses it', 2, () => json({ code: 21211 }, 400)],
    ['a refusal is cut off', 2, cutOff(400)],
    ['Twilio is overloaded', 2, () => json({}, 503)],
    ['the connection is refused', 2, failure('ECONNREFUSED')],
    ['the address is not found', 2, failure('ENOTFOUND')],
  ])('is sent again only if it cannot have gone out: %s', async (_name, expected, reply) => {
    await signUp();
    twilio = reply;
    await runAlerts();
    later(15 * MINUTE);
    await runAlerts();
    expect(texts).toHaveLength(expected);
  });
});

describe('when Twilio answers slowly', () => {
  const RIDERS = 12;

  beforeEach(async () => {
    await signUp();
    for (let i = 2; i <= RIDERS; i++) {
      await signUp(number(i), {}, `u${i}`);
      otherAlerts.push({ ...alert, id: i, user_id: `u${i}` });
    }
  });

  it.each([
    ['accepts', 201],
    ['refuses', 400],
  ])('stops texting in time to push to the rest and start fishing alerts when it %s', async (_name, code) => {
    pushSubs = Array.from({ length: RIDERS }, (_, i) => pushTo(`u${i + 1}`));
    twilio = () => { later(7000); return json({}, code); };
    const startedAt = Date.now();
    await runAlerts();
    expect(texts).toHaveLength(5); // the last one starts 28 seconds in
    expect(pushes).toHaveLength(code === 201 ? RIDERS - 5 : RIDERS);
    expect(stages.map(stage => stage.path)).toEqual(['/api/internal/5-fishing-alerts']);
    expect(stages[0].at - startedAt).toBeLessThan(45_000);
  });

  it('texts riders with no push device on the next runs, once each', async () => {
    twilio = () => { later(7000); return json({}, 201); };
    for (let i = 0; i < 4; i++) { await runAlerts(); later(15 * MINUTE); }
    expect(texts).toHaveLength(RIDERS);
    expect(new Set(texts.map(t => t.To)).size).toBe(RIDERS);
  });

  it('counts slow work before the first text too', async () => {
    onRead = () => { onRead = null; later(31_000); };
    await runAlerts();
    expect(texts).toHaveLength(0);
  });

  it('texts everyone when it is quick', async () => {
    twilio = () => { later(500); return json({}, 201); };
    await runAlerts();
    expect(texts).toHaveLength(RIDERS);
  });
});

describe('a number marked confirmed straight in the database', () => {
  beforeEach(withPush);

  it.each([
    ['a made-up confirmation', async () => { row = { user_id: 'u1', phone: FRIEND, alerts: { ...DEFAULTS, ...claimed(FRIEND) } }; }],
    ['a made-up signature', async () => { row = { user_id: 'u1', phone: FRIEND, alerts: { ...claimed(FRIEND), sms_proof: 'f'.repeat(64) } }; }],
    ['a signature of the wrong type', async () => { row = { user_id: 'u1', phone: FRIEND, alerts: { ...claimed(FRIEND), sms_proof: { a: 1 } } }; }],
    ['their own confirmation moved to another number', async () => {
      await signUp();
      row.phone = FRIEND;
      row.alerts.sms_verified_phone = FRIEND;
    }],
    ['their own confirmation with different consent wording', async () => {
      await signUp();
      row.alerts.sms_consent_version = '2020-01-01';
    }],
    ['their own confirmation with a different date', async () => {
      await signUp();
      row.alerts.sms_verified_at = '2027-01-01T00:00:00.000Z';
    }],
    ["another server's signature", async () => {
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-key');
      await signUp();
      vi.unstubAllEnvs();
    }],
    ['the signature of a code they were sent', async () => {
      await sendCode();
      const { phone, sent_at: sentAt, consent, hash } = row.alerts.sms_pending;
      row.phone = phone;
      row.alerts = {
        sms_verified_phone: phone, sms_verified_at: sentAt, sms_consent_at: consent, sms_consent_version: codeIn(texts.pop()), sms_proof: hash,
      };
    }],
    ["another account's confirmation", async () => {
      await signUp(FRIEND, {}, 'u2');
      row = { ...structuredClone(others.u2), user_id: 'u1' };
    }],
  ])('is not texted with %s', async (_name, arrange) => {
    await arrange();
    expect((await runAlerts()).code).toBe(200);
    expect(texts).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect((await status()).verified).toBe(false);
  });

  it.each([
    ['moved to another number', (pending) => { pending.phone = FRIEND; }],
    ['given more time', (pending) => { later(11 * MINUTE); pending.sent_at = new Date().toISOString(); }],
    ['given a different consent record', (pending) => { pending.consent = '2020-01-01'; }],
  ])('cannot be confirmed with a code that was %s', async (_name, change) => {
    await sendCode();
    change(row.alerts.sms_pending);
    expect((await verify(codeIn(texts[0]))).code).toBe(400);
    expect((await status()).verified).toBe(false);
  });

  it('cannot be confirmed with a code copied from another account', async () => {
    await sendCode(FRIEND, { user: 'u2' });
    row = { ...structuredClone(others.u2), user_id: 'u1' };
    expect((await verify(codeIn(texts[0]))).code).toBe(400);
    expect((await status()).verified).toBe(false);
  });
});

describe('saving settings', () => {
  beforeEach(() => signUp());

  it.each([
    ['LiftForecast', { alerts: { windThreshold: 15, quietStart: '21:00', quietEnd: '06:00' }, activities: ['kiting'] }],
    ['an older LiftForecast page that also sends the number', { phone: PHONE, alerts: { windThreshold: 15 } }],
    ['NotWindy', { alerts: { fishingAlerts: { morningBriefing: true }, quietStart: '22:00', quietEnd: '07:00' } }],
  ])('keeps the confirmation when %s saves', async (_name, body) => {
    expect((await call(preferences, body)).code).toBe(200);
    expect(await status()).toMatchObject({ phone: PHONE, verified: true });
    expect(row.alerts).toMatchObject(body.alerts);
    await runAlerts();
    expect(texts).toHaveLength(1);
  });

  it('keeps wind settings and a pause when NotWindy saves', async () => {
    await call(preferences, { alerts: { paused: true } });
    await call(preferences, { alerts: { fishingAlerts: {}, quietStart: '22:00', quietEnd: '07:00' } });
    expect(row.alerts.windThreshold).toBe(12);
    expect(await status()).toMatchObject({ paused: true });
  });

  it('cannot confirm a number', async () => {
    row = { user_id: 'u1', phone: null, alerts: DEFAULTS };
    await call(preferences, { phone: FRIEND, alerts: claimed(FRIEND) });
    expect(JSON.stringify(row.alerts)).not.toContain('sms_');
    expect(await status()).toMatchObject({ verified: false });
    await runAlerts();
    expect(texts).toHaveLength(0);
  });

  it.each([['a different number', FRIEND], ['no number', null]])('drops the confirmation when saved with %s', async (_name, phone) => {
    await call(preferences, { phone });
    expect(row.phone).toBe(phone);
    expect(Object.keys(row.alerts).filter(k => k.startsWith('sms_'))).toEqual([]);
  });

  it('never returns confirmation details or the code', async () => {
    const asked = await sendCode(FRIEND);
    const code = codeIn(texts[0]);
    const replies = [
      asked,
      await call(smsVerify, { action: 'status' }),
      await call(preferences, undefined, { method: 'GET' }),
      await save({ alerts: { windThreshold: 14 } }),
      await verify(wrongFor(code)),
    ];
    for (const { body, headers } of replies) {
      const reply = JSON.stringify([body, headers]);
      expect(reply).not.toMatch(/sms_|[0-9a-f]{64}/);
      expect(reply).not.toContain(code);
    }
    expect(JSON.stringify(row)).not.toContain(code);
  });

  it('reports an outage instead of saving over the stored settings', async () => {
    const before = structuredClone(row);
    failDb = true;
    expect((await call(preferences, { alerts: { windThreshold: 15 } })).code).toBe(500);
    failDb = false;
    expect(row).toEqual(before);
  });
});

describe('changes made at the same moment', () => {
  const pause = () => save({ alerts: { paused: true } });

  it('keeps a pause when other settings are saved', async () => {
    await signUp();
    const replies = await Promise.all([pause(), save({ alerts: { windThreshold: 15 } }), save({ activities: ['sailing'] })]);
    expect(replies.map(r => r.code)).toEqual([200, 200, 200]);
    expect(row.alerts).toMatchObject({ paused: true, windThreshold: 15 });
    expect(row.activities).toEqual(['sailing']);
  });

  it('keeps every setting when a new rider saves two at once', async () => {
    await Promise.all([pause(), save({ alerts: { windThreshold: 15 } })]);
    expect(row.alerts).toMatchObject({ paused: true, windThreshold: 15 });
  });

  it.each([['sent', 201], ['refused', 400]])('keeps a pause and other settings saved while a code is being %s', async (_name, code) => {
    await signUp();
    twilio = async () => { await save({ alerts: { paused: true, windThreshold: 15 } }); return json({}, code); };
    await sendCode(FRIEND);
    expect(row.alerts).toMatchObject({ paused: true, windThreshold: 15 });
    expect(await status()).toMatchObject({ paused: true, codePending: code === 201 });
  });

  it.each([['sent', 201], ['refused', 400]])('keeps a number removed while a code is being %s', async (_name, code) => {
    await signUp();
    twilio = async () => { await remove(); return json({}, code); };
    await sendCode(FRIEND);
    expect(await status()).toMatchObject({ phone: null, verified: false, codePending: false });
    expect(JSON.stringify(row)).not.toMatch(/555/);
  });

  it('keeps a pause made after the code was requested', async () => {
    await sendCode();
    await pause();
    await verify(codeIn(texts[0]));
    expect(await status()).toMatchObject({ verified: true, paused: true });
  });

  it('turns alerts back on when someone who had paused confirms a number', async () => {
    await pause();
    await sendCode();
    await verify(codeIn(texts[0]));
    expect(await status()).toMatchObject({ verified: true, paused: false });
  });

  it.each([['pausing', pause], ['removing the number', () => remove()]])('says so, and changes nothing, if %s can never save safely', async (_name, change) => {
    await signUp();
    const before = structuredClone(row);
    onRead = () => { row.updated_at = new Date(Date.parse(row.updated_at) + 1).toISOString(); };
    const res = await change();
    expect(res.code).toBe(500);
    expect(JSON.stringify(res.body)).toContain('Try again');
    expect(row).toEqual({ ...before, updated_at: row.updated_at });
  });

  it('keeps a number removed while its code is being checked', async () => {
    await sendCode();
    redisDown = async () => { await remove(); return json({ result: 1 }); };
    expect((await verify(codeIn(texts[0]))).body.verified).toBeUndefined();
    expect(await status()).toMatchObject({ phone: null, verified: false });
    expect(texts).toHaveLength(1);
  });
});

describe('a code nobody enters', () => {
  const clear = (headers = {}) => call(clearCodes, undefined, { method: 'GET', headers });

  it('is deleted with its number once it expires, and not before', async () => {
    await signUp();
    await sendCode(FRIEND);
    later(10 * MINUTE - 1);
    expect((await clear()).body).toEqual({ cleared: 0, failed: 0 });
    expect((await status()).codePending).toBe(true);
    later(1);
    expect((await clear()).body).toEqual({ cleared: 1, failed: 0 });
    expect(JSON.stringify(row)).not.toContain(FRIEND);
    expect(await status()).toMatchObject({ phone: PHONE, verified: true });
  });

  it('is deleted even if its time was changed in the database', async () => {
    await sendCode();
    for (const time of ['9999-01-01T00:00:00Z', 'never', null]) {
      row.alerts.sms_pending = { phone: PHONE, sent_at: time };
      await clear();
      expect(JSON.stringify(row)).not.toContain(PHONE);
    }
  });

  it('is checked every 5 minutes', () => {
    const { crons } = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url)));
    expect(crons).toContainEqual({ path: '/api/cron/clear-codes', schedule: '*/5 * * * *' });
  });

  it('needs the cron secret when there is one', async () => {
    vi.stubEnv('CRON_SECRET', 'secret');
    expect((await clear()).code).toBe(401);
    expect((await clear({ authorization: 'Bearer secret' })).code).toBe(200);
  });

  it('keeps a new code requested while the old one is being deleted', async () => {
    await sendCode();
    later(10 * MINUTE);
    const old = structuredClone(row.alerts.sms_pending);
    onRead = () => {
      onRead = null;
      row.alerts.sms_pending = { ...old, sent_at: new Date().toISOString(), hash: 'new' };
    };
    await clear();
    expect(row.alerts.sms_pending.hash).toBe('new');
  });

  it('reports a database outage', async () => {
    failDb = true;
    expect((await clear()).code).toBe(500);
  });

  it('reports a number it could not delete', async () => {
    await sendCode();
    later(10 * MINUTE);
    onRead = () => { failDb = true; };
    const res = await clear();
    expect(res.code).toBe(500);
    expect(res.body).toEqual({ cleared: 0, failed: 1 });
  });
});

describe('confirming a number', () => {
  it('confirms, texts the welcome message, and records what was agreed to', async () => {
    expect((await sendCode()).body).toMatchObject({ sent: true });
    expect(await status()).toMatchObject({ verified: false, codePending: true, pendingPhone: PHONE });
    expect((await verify(codeIn(texts[0]))).body).toEqual({ verified: true });
    expect(await status()).toMatchObject({ phone: PHONE, verified: true, codePending: false, paused: false });
    expect(row.alerts).toMatchObject({
      sms_verified_phone: PHONE, sms_consent_version: '2026-12-27', sms_consent_at: NOON.toISOString(),
    });
    expect(texts[1].Body).toMatch(/LiftForecast.*rates may apply.*HELP.*STOP/);
  });

  it.each([
    ['texting is not set up', () => useTwilio(false), 'twilio-not-configured'],
    ['Twilio refuses', () => { twilio = () => json({ code: 21211 }, 400); }, 'sms-failed'],
    ['Twilio is unreachable', () => { twilio = () => { throw new Error('offline'); }; }, 'sms-failed'],
    ['the number replied STOP', () => { twilio = () => json({ code: 21610 }, 400); }, 'opted-out'],
  ])('does not say a code was sent when %s', async (_name, arrange, reason) => {
    arrange();
    expect((await sendCode()).body).toMatchObject({ sent: false, reason });
    expect(JSON.stringify(row)).not.toContain(PHONE);
    expect(await status()).toMatchObject({ phone: null, codePending: false });
  });

  it('says whether texting is set up', async () => {
    expect((await status()).textingAvailable).toBe(true);
    useTwilio(false);
    expect((await status()).textingAvailable).toBe(false);
  });

  it('sends nothing without consent', async () => {
    const res = await call(smsVerify, { action: 'send-code', phone: PHONE });
    expect(res.code).toBe(400);
    expect(texts).toHaveLength(0);
  });

  it('sends codes only to US and Canada numbers', async () => {
    expect((await sendCode('+447700900123')).code).toBe(400);
    expect(texts).toHaveLength(0);
  });

  it('keeps the old confirmed number until the new one is confirmed', async () => {
    await signUp();
    await sendCode(FRIEND);
    expect(await status()).toMatchObject({ phone: PHONE, verified: true, codePending: true, pendingPhone: FRIEND });
    await verify(codeIn(texts[0]));
    expect(await status()).toMatchObject({ phone: FRIEND, verified: true });
  });

  it('keeps an earlier code working when a resend fails', async () => {
    await sendCode();
    later(MINUTE);
    twilio = () => json({}, 500);
    expect((await sendCode()).body.reason).toBe('sms-failed');
    twilio = () => json({}, 201);
    expect((await verify(codeIn(texts[0]))).body).toEqual({ verified: true });
  });

  describe('guessing', () => {
    let code;
    let checked; // guesses the server compared with the code
    const guess = async () => {
      const { body } = await verify(wrongFor(code));
      if (body.error === 'Incorrect code') checked++;
    };
    beforeEach(() => { checked = 0; });

    afterEach(async () => {
      expect(checked).toBeLessThanOrEqual(5);
      expect((await verify(code)).code).toBe(400);
      expect(await status()).toMatchObject({ verified: false, codePending: false });
    });

    it('stops after 5 wrong tries, and deletes the number', async () => {
      await sendCode();
      code = codeIn(texts[0]);
      for (let i = 0; i < 4; i++) await guess();
      expect((await status()).codePending).toBe(true);
      expect((await verify(wrongFor(code))).body.error).toMatch(/Too many tries/);
      expect(JSON.stringify(row)).not.toContain(PHONE);
    });

    it('still counts early tries just before the code expires', async () => {
      await sendCode();
      code = codeIn(texts[0]);
      for (let i = 0; i < 4; i++) await guess();
      later(10 * MINUTE - 1000);
      expect((await verify(wrongFor(code))).body.error).toMatch(/Too many tries/);
    });

    it('stops when they arrive at once', async () => {
      await sendCode();
      code = codeIn(texts[0]);
      await Promise.all(Array.from({ length: 20 }, guess));
    });

    it('stops when settings are saved at the same time', async () => {
      await sendCode();
      code = codeIn(texts[0]);
      for (let i = 0; i < 10; i++) await Promise.all([guess(), save({ alerts: { windThreshold: i + 5 } }), guess()]);
    });

    it('counts tries made while the text is still being sent', async () => {
      twilio = async (text) => {
        code = codeIn(text);
        for (let i = 0; i < 4; i++) await guess();
        return json({}, 201);
      };
      await sendCode();
      for (let i = 0; i < 4; i++) await guess();
    });

    it('stops even if the user puts their row back after each try', async () => {
      await sendCode();
      code = codeIn(texts[0]);
      const saved = structuredClone(row);
      for (let i = 0; i < 10; i++) { await guess(); row = structuredClone(saved); }
      expect((await verify(code)).code).toBe(400);
      row = null;
    });
  });

  it.each([
    ['is unreachable', () => { redisDown = () => { throw new Error('offline'); }; }],
    ['answers with an error', () => { redisDown = () => json({ error: 'ERR max requests limit exceeded' }, 400); }],
    ['answers with nonsense', () => { redisDown = () => json({ result: 'OK' }); }],
    ['is not configured', () => vi.stubEnv('UPSTASH_REDIS_REST_URL', '')],
  ])('checks no code while Redis %s, and accepts it later', async (_name, arrange) => {
    await sendCode();
    arrange();
    expect((await verify(codeIn(texts[0]))).code).toBe(503);
    expect((await status()).verified).toBe(false);
    const logged = console.error.mock.calls.flat().map(String).join('\n');
    expect(logged).toContain('refusing the code');
    expect(logged).not.toMatch(/[0-9a-f]{64}/);
    redisDown = null;
    vi.unstubAllEnvs();
    expect((await verify(codeIn(texts[0]))).body).toEqual({ verified: true });
  });

  it('checks no code when Redis never answers, and asks it only once', async () => {
    await sendCode();
    let asked = 0;
    redisDown = ({ signal }) => new Promise((_resolve, reject) => {
      asked++;
      signal?.addEventListener('abort', () => reject(signal.reason)); // without a limit, hangs until the test times out
    });
    expect((await verify(codeIn(texts[0]))).code).toBe(503);
    expect(asked).toBe(1);
  }, 6000);

  it('asks Redis once when it fails, so one guess is never counted twice', async () => {
    await sendCode();
    let asked = 0;
    redisDown = () => { asked++; throw new Error('offline'); };
    await verify(codeIn(texts[0]));
    expect(asked).toBe(1);
  });

  it('gives a new code, and another rider, their own 5 tries', async () => {
    await sendCode();
    for (let i = 0; i < 5; i++) await verify(wrongFor(codeIn(texts[0])));
    later(MINUTE);
    await sendCode();
    await sendCode(FRIEND, { user: 'u2' });
    expect((await verify(codeIn(texts[1]))).body).toEqual({ verified: true });
    expect((await verify(codeIn(texts[2]), 'u2')).body).toEqual({ verified: true });
  });

  it('keeps nothing in Redis for longer than the code works', async () => {
    await sendCode();
    await verify(wrongFor(codeIn(texts[0])));
    const [key] = await redis.keys('code-tries:*');
    expect(await redis.pttl(key)).toBeGreaterThan(0);
    expect(await redis.pttl(key)).toBeLessThanOrEqual(10 * MINUTE);
  });

  it('rejects a code after 10 minutes', async () => {
    await sendCode();
    vi.setSystemTime(NOON.getTime() + 11 * 60 * 1000);
    expect((await verify(codeIn(texts[0]))).code).toBe(400);
    expect((await status()).verified).toBe(false);
  });

  it('removes the number and its confirmation, and keeps other settings', async () => {
    await signUp();
    expect((await remove()).body).toEqual({ removed: true });
    expect(row.phone).toBeNull();
    expect(row.alerts).toMatchObject(DEFAULTS);
    expect(JSON.stringify(row)).not.toMatch(/sms_/);
    await runAlerts();
    expect(texts).toHaveLength(0);
  });
});

describe('limits on code requests', () => {
  const ipOf = (i) => `198.51.${i >> 8}.${i & 255}`;

  it('texts one number once when many accounts ask at the same moment', async () => {
    const replies = await crowd(50, (i) => [PHONE, { user: `u${i}`, ip: ipOf(i) }]);
    expect(texts).toHaveLength(1);
    expect(replies.filter(r => r.body.sent)).toHaveLength(1);
    expect(replies.filter(r => r.code === 429)).toHaveLength(49);
  });

  it('texts one number at most 3 times in any 24 hours, however many accounts ask', async () => {
    for (let i = 0; i < 24 * 4; i++) {
      await sendCode(PHONE, { user: `u${i}`, ip: ipOf(i) });
      later(15 * MINUTE - 1);
    }
    expect(texts).toHaveLength(3);
  });

  it('texts at most 5 codes a day for one account, even all at once', async () => {
    await crowd(50, (i) => [number(i), { ip: ipOf(i) }]);
    expect(texts).toHaveLength(5);
  });

  it.each([
    ['account', 5, 24 * 60, (i) => [number(i), { ip: ipOf(i) }]],
    ['IP address', 10, 60, (i) => [number(i), { user: `u${i}` }]],
    ['everyone', 100, 24 * 60, (i) => [number(i), { user: `u${i}`, ip: ipOf(i) }]],
  ])('frees a place for the %s limit exactly when its time is up, and not before', async (_name, max, minutes, request) => {
    await crowd(max, request);
    expect(texts).toHaveLength(max);
    later(minutes * MINUTE - 1);
    expect((await sendCode(...request(max))).code).toBe(429);
    later(1);
    expect((await sendCode(...request(max))).body.sent).toBe(true);
  });

  it('counts one number once, however it is typed', async () => {
    const typed = ['8015550100', '(801) 555-0100', '+1 801.555.0100', '1-801-555-0100', PHONE];
    await crowd(typed.length, (i) => [typed[i], { user: `u${i}`, ip: ipOf(i) }]);
    expect(texts).toHaveLength(1);
  });

  it.each([
    ['later addresses in the header', (i) => ({ ip: `203.0.113.1, ${ipOf(i)}` })],
    ['headers the host does not set', (i) => ({ headers: { 'x-real-ip': ipOf(i), forwarded: `for=${ipOf(i)}` } })],
  ])('cannot be avoided with %s', async (_name, request) => {
    await crowd(20, (i) => [number(i), { user: `u${i}`, ...request(i) }]);
    expect(texts).toHaveLength(10);
  });

  it('takes no place when texting is not set up', async () => {
    useTwilio(false);
    await sendCode();
    expect(await redis.keys('*')).toEqual([]);
  });

  it('texts at most 10 codes an hour for one IP address, even all at once', async () => {
    await crowd(50, (i) => [number(i), { user: `u${i}` }]);
    expect(texts).toHaveLength(10);
    later(60 * MINUTE);
    expect((await sendCode(number(99), { user: 'u99' })).body.sent).toBe(true);
  });

  it('counts one IPv6 network as one address', async () => {
    await crowd(30, (i) => [number(i), { user: `u${i}`, ip: i % 2 ? `2001:db8:0:1::${i.toString(16)}` : `2001:db8::1:0:0:0:${i.toString(16)}` }]);
    expect(texts).toHaveLength(10);
    await sendCode(number(99), { user: 'u99', ip: '2001:db8:0:2::1' });
    expect(texts).toHaveLength(11);
  });

  it('shares one limit between callers with no IP address', async () => {
    await crowd(20, (i) => [number(i), { user: `u${i}`, ip: '' }]);
    expect(texts).toHaveLength(10);
  });

  it('stops at 100 codes a day in total, even all at once', async () => {
    const replies = await crowd(150, (i) => [number(i), { user: `u${i}`, ip: ipOf(i) }]);
    expect(texts).toHaveLength(100);
    expect(replies.filter(r => r.body.reason === 'daily-cap')).toHaveLength(50);
    expect(console.error).toHaveBeenCalledWith('[code-limit] daily cap reached for session-alerts');
  });

  it('keeps texting session alerts after the daily cap is reached or the limiter is down', async () => {
    await signUp();
    await crowd(150, (i) => [number(i), { user: `u${i}`, ip: ipOf(i) }]);
    redisDown = () => { throw new Error('offline'); };
    texts = [];
    await runAlerts();
    expect(texts).toHaveLength(1);
  });

  it('says when to try again, and a try at that time works', async () => {
    await sendCode();
    later(20 * 1000);
    const refused = await sendCode();
    expect(refused.code).toBe(429);
    expect(refused.body).toMatchObject({ sent: false, reason: 'too-many-codes', retryAt: new Date(NOON.getTime() + MINUTE).toISOString() });
    expect(refused.headers['Retry-After']).toBe('40');
    vi.setSystemTime(new Date(refused.body.retryAt));
    expect((await sendCode()).body.sent).toBe(true);
  });

  it('gives the longest wait when several limits are reached', async () => {
    for (let i = 0; i < 3; i++) { await sendCode(); later(MINUTE); }
    later(-MINUTE + 1000);
    expect((await sendCode()).body.retryAt).toBe(new Date(NOON.getTime() + 24 * 60 * MINUTE).toISOString());
  });

  it('does not count refused requests', async () => {
    await sendCode();
    for (let i = 0; i < 30; i++) await sendCode();
    later(MINUTE);
    expect((await sendCode()).body.sent).toBe(true);
  });

  it('leaves the code already sent, and the confirmed number, alone when it refuses', async () => {
    await sendCode();
    const before = structuredClone(row);
    await sendCode();
    expect(row).toEqual(before);
    expect((await verify(codeIn(texts[0]))).body).toEqual({ verified: true });
  });

  it.each([
    ['is unreachable', () => { redisDown = () => { throw new Error('offline'); }; }],
    ['answers with an error', () => { redisDown = () => json({ error: 'ERR max requests limit exceeded' }, 400); }],
    ['answers with nonsense', () => { redisDown = () => json({ result: 'OK' }); }],
    ['is not configured', () => vi.stubEnv('UPSTASH_REDIS_REST_URL', '')],
  ])('refuses codes and saves nothing when the limiter %s', async (_name, arrange) => {
    arrange();
    const res = await sendCode();
    expect(res.code).toBe(503);
    expect(res.body).toMatchObject({ sent: false, reason: 'limit-unavailable' });
    expect(texts).toHaveLength(0);
    expect(row).toBeNull();
  });

  it('refuses codes when the limiter never answers', async () => {
    redisDown = ({ signal }) => new Promise((_resolve, reject) => {
      if (!signal) return; // would hang until the test times out
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    expect((await sendCode()).code).toBe(503);
    expect(texts).toHaveLength(0);
  }, 6000);

  it('asks the limiter once when it fails, so one request never takes two places', async () => {
    let asked = 0;
    redisDown = () => { asked++; throw new Error('offline'); };
    await sendCode();
    expect(asked).toBe(1);
  });

  it("scrambles with the server's key, so the same number can't be looked up without it", async () => {
    await sendCode();
    const keys = await redis.keys('*');
    await redis.flushall();
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-key');
    await sendCode();
    expect((await redis.keys('*')).filter(key => keys.includes(key))).toEqual([]);
  });

  it('gives Redis only scrambled phone numbers and IP addresses, each for at most 24 hours', async () => {
    const DAY = 24 * 60 * MINUTE;
    await sendCode();
    const first = await redis.keys('*');
    expect(first.length).toBeGreaterThan(0);
    later(23 * 60 * MINUTE);
    expect((await sendCode()).body.sent).toBe(true);
    for (const key of await redis.keys('*')) {
      expect(key + await redis.get(key)).not.toMatch(/8015550100|203\.0\.113/);
      expect(await redis.pttl(key)).toBeGreaterThan(0);
      expect(await redis.pttl(key)).toBeLessThanOrEqual(key.startsWith('code-limit:ip:') ? 60 * MINUTE : DAY);
    }
    later(60 * MINUTE);
    const second = await redis.keys('code-limit:phone:*');
    expect(second).toHaveLength(1);
    expect(first).not.toContain(second[0]);
  });

  it.each([
    ['Twilio rejects the number', () => { twilio = ({ To }) => json({ code: 21211, message: `The 'To' number ${To} is not a valid phone number.` }, 400); }],
    ['Redis returns an error', () => { redisDown = () => json({ error: 'ERR' }, 400); }],
  ])('logs no phone number, IP address or scrambled form when %s', async (_name, arrange) => {
    arrange();
    expect((await sendCode()).body.sent).toBe(false);
    const logged = ['log', 'warn', 'error'].flatMap(level => console[level].mock.calls).map(args => args.map(String).join(' ')).join('\n');
    expect(logged).not.toBe('');
    expect(logged).not.toMatch(/8015550100|203\.0\.113|[0-9a-f]{64}/);
  });
});
