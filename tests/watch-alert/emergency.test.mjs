import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEVICE, fakeTwilio, net, pairWatch, POSITION, reset, RIDERS, sendAlert, sql, startPairing, stopTwilio } from './harness.mjs';

beforeEach(reset);
afterEach(() => { stopTwilio(); assert.deepEqual(net.unexpected, []); });

const stored = () => Number(sql('SELECT count(*) FROM emergency_alerts')[0]);

test('no login, an unknown token, an unused code and a bad login are all refused', async () => {
  const { token: unpaired } = await startPairing();
  for (const auth of [undefined, 'wt_wrong', unpaired, 'login-nobody', DEVICE]) {
    assert.equal((await sendAlert(auth)).code, 401, String(auth));
  }
  assert.equal(stored(), 0);
});

test("a paired watch's alert is saved with its rider and device", async () => {
  const token = await pairWatch();
  await sendAlert(token);
  assert.deepEqual(sql('SELECT user_id, device_id, latitude, longitude FROM emergency_alerts'),
    [`${RIDERS.ann}|${DEVICE}|${POSITION.lat}|${POSITION.lon}`]);
});

test('impossible positions are refused', async () => {
  const token = await pairWatch();
  for (const [lat, lon] of [[0, 0], [91, 0], [40, -181], [null, null], ['40.3', '-111.8'], [40.3, undefined]]) {
    assert.equal((await sendAlert(token, { lat, lon })).code, 400, `${lat}, ${lon}`);
  }
  assert.equal(stored(), 0);
});

test('with nobody to notify, the reply is an error and never says sent', async () => {
  fakeTwilio();
  const token = await pairWatch();
  const res = await sendAlert(token);
  assert.equal(res.code, 409);
  assert.deepEqual(res.body, {
    status: 'not_sent', reason: 'no_contacts', stored: true, contacts_accepted: 0, contacts_total: 0,
  });
});

test('a database outage is an error, not a refused watch', async () => {
  const token = await pairWatch();
  net.databaseDown = true;
  assert.equal((await sendAlert(token)).code, 503);
});

test('a rate limiter outage does not block an alert', async () => {
  const token = await pairWatch();
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
  try {
    for (const answer of [() => new Response('down', { status: 500 }), () => new Promise(() => {})]) {
      net.extra = (url) => (url.hostname === 'redis.test' ? answer() : null);
      const start = Date.now();
      assert.equal((await sendAlert(token)).body.stored, true);
      assert.ok(Date.now() - start < 2500, `held for ${Date.now() - start} ms`);
    }
  } finally {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  }
});

test('the alert function is allowed longer than a slow text service takes', () => {
  const { functions } = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url)));
  assert.equal(functions['api/emergency-location.js'].maxDuration, 30);
});
