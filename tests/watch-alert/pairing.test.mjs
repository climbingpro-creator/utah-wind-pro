import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asClient, call, DEVICE, net, pairWatch, reset, RIDERS, sendAlert, sql, startPairing, watchState,
} from './harness.mjs';

beforeEach(reset);
afterEach(() => assert.deepEqual(net.unexpected, []));

const upload = (device) => call('session-upload', {
  headers: { 'content-type': 'application/json' },
  body: { type: 'kite_session', duration_s: 600, distance_nm: 2, max_speed_kts: 20, avg_speed_kts: 10, device, timestamp: 1 },
});
const owner = () => sql('SELECT user_id FROM kite_sessions')[0];
const link = (rider, body) => call('garmin-link', { auth: `login-${rider}`, body });

test('entering the code on the watch pairs it and gives its uploads an owner', async () => {
  const { token, code } = await startPairing();
  assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
  assert.equal(await watchState(token), 'waiting');

  const res = await link('ann', { pair_code: ` ${code.slice(0, 4).toLowerCase()}-${code.slice(4)} ` });
  assert.equal(res.code, 200);
  assert.equal(await watchState(token), 'paired');

  assert.equal((await upload(DEVICE)).code, 200);
  assert.equal(owner(), RIDERS.ann);
});

test('a typed device ID no longer links anything', async () => {
  for (const id of [DEVICE.slice(0, 8), DEVICE]) {
    assert.equal((await link('ann', { device_id: id })).code, 400);
  }
  assert.deepEqual(sql('SELECT * FROM garmin_devices'), []);
});

test('a code works once', async () => {
  const { token, code } = await startPairing();
  assert.equal((await link('ann', { pair_code: code })).code, 200);
  assert.equal((await link('bob', { pair_code: code })).code, 400);
  assert.equal(sql('SELECT user_id FROM watch_tokens')[0], RIDERS.ann);
  assert.equal(await watchState(token), 'paired');
});

test('two riders entering one code at the same moment: exactly one gets the watch', async () => {
  const { code } = await startPairing();
  const results = await Promise.all(['ann', 'bob', 'ann', 'bob'].map((r) => link(r, { pair_code: code })));
  assert.deepEqual(results.map((r) => r.code).sort(), [200, 400, 400, 400]);
});

test('an expired code does nothing, and is cleaned up', async () => {
  const { token, code } = await startPairing();
  sql("UPDATE watch_tokens SET pair_expires_at = NOW() - interval '1 second'");
  assert.equal((await link('ann', { pair_code: code })).code, 400);
  assert.equal(await watchState(token), 'unknown');
  assert.equal((await sendAlert(token)).code, 401);
  await startPairing();
  assert.equal(sql('SELECT count(*) FROM watch_tokens')[0], '1');
});

test('wrong, empty and malformed codes are refused', async () => {
  await startPairing();
  for (const pair_code of ['ZZZZZZZZ', '', 'ABC', 12345678, { eq: 'x' }]) {
    assert.equal((await link('ann', { pair_code })).code, 400);
  }
  assert.equal((await call('garmin-link', { body: { pair_code: 'ABCDEFGH' } })).code, 401);
});

test('only the hash of a token is stored', async () => {
  const token = await pairWatch();
  assert.ok(token.length > 40);
  assert.ok(!sql('SELECT * FROM watch_tokens').join().includes(token));
});

test('pairing again replaces the old token; unlinking cancels it', async () => {
  const first = await pairWatch();
  const second = await pairWatch();
  assert.equal(await watchState(first), 'unknown');
  assert.equal(await watchState(second), 'paired');

  const stranger = await call('garmin-link', { method: 'DELETE', auth: 'login-bob', body: { device_id: DEVICE } });
  assert.equal(stranger.code, 200);
  assert.equal(await watchState(second), 'paired');

  await call('garmin-link', { method: 'DELETE', auth: 'login-ann', body: { device_id: DEVICE } });
  assert.equal(await watchState(second), 'unknown');
  assert.equal((await sendAlert(second)).code, 401);
  assert.deepEqual(sql('SELECT * FROM garmin_devices'), []);
});

test("another account holding the device ID can't be taken over, and can't block alerts", async () => {
  sql(`INSERT INTO garmin_devices (user_id, device_id) VALUES ('${RIDERS.bob}', '${DEVICE}')`);
  const { token, code } = await startPairing();
  const res = await link('ann', { pair_code: code });
  assert.equal(res.code, 200);
  assert.equal(res.body.sessions_linked, false);
  assert.match(res.body.message, /Another account/);
  assert.equal(sql('SELECT user_id FROM garmin_devices')[0], RIDERS.bob);
  assert.equal(await watchState(token), 'paired');

  const list = await link('ann', { action: 'list' });
  assert.deepEqual(list.body.devices.map((d) => [d.device_id, d.alerts_paired]), [[DEVICE, true]]);
});

test('the list shows older links as not paired for alerts', async () => {
  sql(`INSERT INTO garmin_devices (user_id, device_id, device_name) VALUES ('${RIDERS.ann}', '3f9c1ab2', 'Old link')`);
  await pairWatch('ann');
  await pairWatch('bob', 'b'.repeat(40));
  const { devices } = (await link('ann', { action: 'list' })).body;
  assert.deepEqual(devices.map((d) => d.alerts_paired).sort(), [false, true]);
});

test('browsers cannot read tokens or emergency positions, or claim a device ID directly', async () => {
  const token = await pairWatch();
  await sendAlert(token);
  assert.equal(sql('SELECT count(*) FROM emergency_alerts')[0], '1');
  for (const table of ['watch_tokens', 'emergency_alerts']) {
    assert.ok([401, 403].includes((await asClient('anon', table)).status), table);
    assert.equal((await asClient('authenticated', table, { sub: RIDERS.ann })).status, 403, table);
  }
  const claim = await asClient('authenticated', 'garmin_devices', {
    sub: RIDERS.bob, method: 'POST', body: { user_id: RIDERS.bob, device_id: 'c'.repeat(40) },
  });
  assert.equal(claim.status, 403);
});

test('pairing replies are never cached, and outages are reported as failures', async () => {
  assert.equal((await call('watch-pair', { body: { action: 'start', device: DEVICE } })).headers['cache-control'], 'no-store');
  assert.equal((await call('watch-pair', { body: { action: 'start' } })).code, 400);
  assert.equal((await call('watch-pair', { body: {} })).code, 400);
  const token = await pairWatch();
  net.databaseDown = true;
  assert.equal((await call('watch-pair', { body: { action: 'start', device: DEVICE } })).code, 503);
  assert.equal((await call('watch-pair', { auth: token, body: { action: 'status' } })).code, 503);
});
