// Runs the real handlers and the real Supabase client. Every network call is
// answered below, and an unknown address fails the test, so no text is sent.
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

const NOON = new Date('2026-12-27T19:00:00Z'); // 12:00 PM Mountain
const ELEVEN_PM = new Date('2026-12-28T06:00:00Z'); // 11:00 PM Mountain, 6 AM UTC
const PHONE = '+18015550100';
const FRIEND = '+18015550199';
const DEFAULTS = { windThreshold: 12, quietStart: '22:00', quietEnd: '07:00' };
const confirmed = (phone = PHONE) => ({
  sms_verified: true, sms_verified_at: '2026-12-27T18:00:00.000Z', sms_verified_phone: phone,
});

let row; // the signed-in user's user_preferences row
let alert; // their session alert
let pushSubs;
let texts;
let twilio;
let failDb;

const useTwilio = (on) => {
  const values = { TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'test', TWILIO_FROM_NUMBER: '+18005550100' };
  for (const [key, value] of Object.entries(values)) {
    if (on) process.env[key] = value; else delete process.env[key];
  }
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function matches(record, params) {
  return [...params].every(([key, filter]) => {
    if (!filter.startsWith('eq.')) return true;
    const value = key.split(/->>?/).reduce((v, k) => v?.[k], record);
    return String(value) === filter.slice(3);
  });
}

function database(table, method, url, body, single) {
  if (table !== 'user_preferences') {
    if (table === 'session_alerts') {
      if (method === 'PATCH') Object.assign(alert, body);
      return json(alert ? [alert] : []);
    }
    if (table === 'subscriptions') return json([{ user_id: 'u1', tier: 'pro', status: 'active' }]);
    if (table === 'push_subscriptions') return json(pushSubs);
  }
  if (failDb) return json({ message: 'db down' }, 500);
  if (method === 'POST') row = { ...(row || { alerts: DEFAULTS, phone: null }), ...body };
  const found = row && matches(row, url.searchParams) ? [row] : [];
  if (method === 'PATCH' && found.length) Object.assign(row, body);
  if (single && !found.length) return json({ code: 'PGRST116', message: 'no rows' }, 406);
  return json(single ? found[0] : found, method === 'POST' ? 201 : 200);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  row = null;
  alert = { id: 1, user_id: 'u1', spot_id: 'utah-lake-zigzag', discipline: 'kiting', min_wind_mph: 10, enabled: true };
  pushSubs = [];
  pushes.length = 0;
  texts = [];
  twilio = () => json({ sid: 'SM1', status: 'queued' }, 201);
  failDb = false;
  useTwilio(true);
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? input);
    const method = init.method || 'GET';
    if (url.host === 'api.twilio.com') {
      const text = Object.fromEntries(new URLSearchParams(init.body));
      texts.push(text);
      return twilio(text);
    }
    if (url.pathname === '/auth/v1/user') return json({ id: 'u1', aud: 'authenticated' });
    if (url.host === 'db.test') {
      const single = String(new Headers(init.headers).get('accept')).includes('vnd.pgrst.object');
      return database(url.pathname.split('/').pop(), method, url, init.body && JSON.parse(init.body), single);
    }
    if (url.host === 'redis.test') {
      const hourly = Array.from({ length: 5 }, (_, i) => ({ time: new Date(Date.now() + i * 3600000).toISOString(), speed: 18, dir: 'S', text: 'Sunny' }));
      return json({ result: JSON.stringify({ grids: { 'utah-lake': { hourly } } }) });
    }
    if (url.pathname.startsWith('/api/internal/')) return json({}); // the next pipeline stage
    throw new Error(`unexpected call to ${url}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function call(handler, body, { method = 'POST', headers = { authorization: 'Bearer a.b.c' } } = {}) {
  const res = {
    setHeader() {}, status(code) { this.code = code; return this; },
    json(reply) { this.body = structuredClone(reply); return this; }, end() { return this; },
  };
  await handler({ method, headers, body, query: {} }, res);
  return res;
}
const sendCode = (phone = PHONE) => call(smsVerify, { action: 'send-code', phone, consent: '2026-12-27' });
const verify = (code) => call(smsVerify, { action: 'verify', code });
const status = async () => (await call(smsVerify, { action: 'status' })).body;
const codeIn = (text) => text.Body.match(/\d{6}/)[0];
const runAlerts = () => call(sessionAlerts, {}, { headers: { 'x-internal-key': 'internal' } });
const withPush = () => { pushSubs = [{ user_id: 'u1', endpoint: 'https://push.test', p256dh: 'k', auth_key: 'k' }]; };

describe('session alerts', () => {
  it('texts a confirmed number, with opt-out wording, in one text segment', async () => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
    await runAlerts();
    expect(texts).toHaveLength(1);
    expect(texts[0].To).toBe(PHONE);
    expect(texts[0].Body).toContain('Reply STOP to opt out.');
    expect(texts[0].Body).toMatch(/^[\x20-\x7e]{1,160}$/);
    expect(alert.last_notified_at).toBeTruthy();
  });

  it.each([
    ['was never confirmed', { sms_verified: false }],
    ['was confirmed before the number was recorded', { sms_verified: true }],
    ['replaced the confirmed one', confirmed(FRIEND)],
  ])('does not text a number that %s, and uses push', async (_name, consent) => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...consent } };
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
  ])('holds the text and the push %s', async (_name, settings, now) => {
    vi.setSystemTime(now);
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed(), ...settings } };
    withPush();
    await runAlerts();
    expect(texts).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(alert.last_notified_at).toBeUndefined();
  });

  it('sends again once quiet hours end', async () => {
    vi.setSystemTime(new Date('2026-12-28T14:00:00Z')); // 7:00 AM Mountain
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
    await runAlerts();
    expect(texts).toHaveLength(1);
  });

  it('sends nothing when the settings cannot be read', async () => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed(), paused: true } };
    withPush();
    failDb = true;
    expect((await runAlerts()).code).toBe(500);
    expect(texts.length + pushes.length).toBe(0);
  });

  it('falls back to push when Twilio refuses the text', async () => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
    withPush();
    twilio = () => json({ code: 21610 }, 400);
    await runAlerts();
    expect(pushes).toHaveLength(1);
  });
});

describe('saving settings', () => {
  beforeEach(() => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
  });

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
    await call(preferences, { phone: FRIEND, alerts: confirmed(FRIEND) });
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
    await sendCode(FRIEND);
    const code = codeIn(texts[0]);
    const read = await call(preferences, undefined, { method: 'GET' });
    const saved = await call(preferences, { alerts: { windThreshold: 14 } });
    for (const { body } of [read, saved]) {
      expect(JSON.stringify(body)).not.toMatch(/sms_/);
      expect(JSON.stringify(body)).not.toContain(code);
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
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
    await sendCode(FRIEND);
    expect(await status()).toMatchObject({ phone: PHONE, verified: true, codePending: true, pendingPhone: FRIEND });
    await verify(codeIn(texts[0]));
    expect(await status()).toMatchObject({ phone: FRIEND, verified: true });
  });

  it('keeps an earlier code working when a resend fails', async () => {
    await sendCode();
    twilio = () => json({}, 500);
    await sendCode();
    twilio = () => json({}, 201);
    expect((await verify(codeIn(texts[0]))).body).toEqual({ verified: true });
  });

  it('stops after 5 wrong tries, even in parallel', async () => {
    await sendCode();
    const code = codeIn(texts[0]);
    const wrong = code === '111111' ? '222222' : '111111';
    const replies = await Promise.all(Array.from({ length: 20 }, () => verify(wrong)));
    expect(replies.filter(r => r.body.error === 'Incorrect code').length).toBeLessThanOrEqual(5);
    for (let i = 0; i < 5; i++) await verify(wrong);
    expect((await verify(code)).code).toBe(400);
    expect(await status()).toMatchObject({ verified: false, codePending: false });
  });

  it('rejects a code after 10 minutes', async () => {
    await sendCode();
    vi.setSystemTime(NOON.getTime() + 11 * 60 * 1000);
    expect((await verify(codeIn(texts[0]))).code).toBe(400);
    expect((await status()).verified).toBe(false);
  });

  it('removes the number and its confirmation, and keeps other settings', async () => {
    row = { user_id: 'u1', phone: PHONE, alerts: { ...DEFAULTS, ...confirmed() } };
    expect((await call(smsVerify, { action: 'remove' })).body).toEqual({ removed: true });
    expect(row.phone).toBeNull();
    expect(row.alerts).toEqual(DEFAULTS);
    await runAlerts();
    expect(texts).toHaveLength(0);
  });
});
