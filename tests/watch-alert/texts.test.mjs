import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { alertText, cancelText, codeText } from '../../api/lib/emergencyTexts.js';
import {
  addContact, call, fakeTwilio, net, pairWatch, reset, sendAlert, sql, stopTwilio,
} from './harness.mjs';

const SAM = '+18015550101';
const KIM = '+18015550102';
let twilio;
let watch;
beforeEach(async () => { reset(); twilio = fakeTwilio(); watch = await pairWatch('ann'); });
afterEach(() => { stopTwilio(); assert.deepEqual(net.unexpected, []); });

async function contacts(...phones) {
  for (const phone of phones) await addContact(twilio, 'ann', phone);
  twilio.texts.length = 0;
}
const cancel = () => sendAlert(watch, { type: 'KITE_EMERGENCY_CANCEL', lat: undefined, lon: undefined });
/** Makes everything sent so far look this much older. */
const later = (minutes) => sql(`UPDATE emergency_contacts SET last_text_at = last_text_at - interval '${minutes} minutes',
  last_cancel_at = last_cancel_at - interval '${minutes} minutes'`);
const status = async () => (await call('watch-pair', { auth: watch, body: { action: 'status' } })).body;

test('an alert texts every contact with the name, position and STOP wording, and no link', async () => {
  await contacts(SAM, KIM);
  const res = await sendAlert(watch);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { status: 'armed_and_sent', stored: true, contacts_accepted: 2, contacts_total: 2 });
  assert.deepEqual(twilio.texts.map((t) => t.to).sort(), [SAM, KIM]);
  const { body } = twilio.texts[0];
  for (const part of ['LiftForecast', 'Ann Rider needs help', '40.30200, -111.88100', 'call 911', 'Reply STOP']) {
    assert.ok(body.includes(part), `${part} in: ${body}`);
  }
  assert.doesNotMatch(body, /http|www|\.com/);
});

test('the texts are plain ASCII and at most 2 segments with the longest name', () => {
  const rider = 'A'.repeat(40);
  for (const text of [
    alertText({ rider, lat: -40.302, lon: -111.88112, currentFix: false, isUpdate: true, now: new Date('2026-12-27T23:59:00Z') }),
    cancelText({ rider }),
    codeText({ rider, code: '123456' }),
  ]) {
    assert.match(text, /^[\x20-\x7e]+$/);
    assert.ok(text.length <= 306, `${text.length}: ${text}`);
  }
});

test('the text says when the position is old, and gives Utah time', () => {
  const text = alertText({ rider: 'Ann', lat: 40.3, lon: -111.8, currentFix: false, now: new Date('2026-07-01T20:05:00Z') });
  assert.match(text, /Last known location .* at Jul 1, 2:05 PM MDT/);
});

test('10 alerts in 10 minutes give a contact at most 3 texts', async () => {
  await contacts(SAM);
  for (let i = 0; i < 10; i++) {
    const res = await sendAlert(watch, { type: i ? 'KITE_EMERGENCY_UPDATE' : 'KITE_EMERGENCY' });
    assert.equal(res.code, 200);
    assert.equal(res.body.contacts_accepted, 1);
    later(1);
  }
  assert.equal(twilio.texts.length, 2);
  assert.match(twilio.texts[1].body, /still needs help/);
});

test('alerts at the same moment text a contact once', async () => {
  await contacts(SAM);
  await Promise.all(Array.from({ length: 8 }, () => sendAlert(watch)));
  assert.equal(twilio.texts.length, 1);
});

for (const [name, setUp] of [
  ['bad number', () => twilio.failWith(SAM, 21211)],
  ['sender not registered', () => twilio.failWith(SAM, 30034)],
  ['wrong password', () => twilio.failWith(SAM, 20003, 401)],
  ['text service down', () => twilio.failWith(SAM, null, 500)],
  ['text service unreachable', () => twilio.failWith(SAM, 'network')],
  ['reply marks it failed', () => twilio.failWith(SAM, 30034, 201)],
]) {
  test(`never says sent when no text was accepted: ${name}`, async () => {
    await contacts(SAM);
    setUp();
    const res = await sendAlert(watch);
    assert.equal(res.code, 502);
    assert.equal(res.body.status, 'not_sent');
    assert.equal(res.body.contacts_accepted, 0);
    twilio.failWith(SAM, undefined);
    assert.equal((await sendAlert(watch)).code, 200, 'the next alert tries again at once');
  });
}

test('never says sent with no text service, even with a contact', async () => {
  await contacts(SAM);
  stopTwilio();
  const res = await sendAlert(watch);
  assert.equal(res.code, 503);
  assert.deepEqual([res.body.status, res.body.reason, res.body.stored], ['not_sent', 'texting_not_set_up', true]);
});

test('counts only the contacts whose text was accepted', async () => {
  await contacts(SAM, KIM);
  twilio.failWith(KIM, 21211);
  const res = await sendAlert(watch);
  assert.equal(res.code, 200);
  assert.deepEqual([res.body.contacts_accepted, res.body.contacts_total], [1, 2]);
});

test('a contact who sent STOP is never counted or texted again', async () => {
  await contacts(SAM);
  twilio.failWith(SAM, 21610);
  const res = await sendAlert(watch);
  assert.notEqual(res.code, 200);
  twilio.failWith(SAM, undefined);
  assert.equal((await sendAlert(watch)).code, 409);
  assert.equal(twilio.texts.length, 0);
  assert.equal((await status()).reason, 'no_contacts');
});

test("an alert never reaches another rider's contacts or someone who hasn't confirmed", async () => {
  await addContact(twilio, 'bob', KIM);
  await addContact(twilio, 'ann', SAM);
  const invite = (await call('emergency-contacts', { auth: 'login-ann', body: { action: 'invite' } })).body.token;
  await call('emergency-contacts', { body: { action: 'agree', token: invite, name: 'Pat', phone: '8015550103', agreed: true } });
  twilio.texts.length = 0;
  await sendAlert(watch);
  assert.deepEqual(twilio.texts.map((t) => t.to), [SAM]);
});

test('unpaired, revoked and made-up tokens text nobody', async () => {
  await contacts(SAM);
  const { token: unpaired } = (await call('watch-pair', { body: { action: 'start', device: 'e'.repeat(40) } })).body;
  sql('DELETE FROM watch_tokens WHERE user_id IS NOT NULL');
  for (const token of [undefined, 'wt_wrong', unpaired, watch]) assert.equal((await sendAlert(token)).code, 401);
  assert.equal(twilio.texts.length, 0);
});

test('stopping tells the contacts who were alerted, once, and a new alert texts at once', async () => {
  await contacts(SAM);
  assert.deepEqual((await cancel()).body, { status: 'cancelled', contacts_told: 0, contacts_total: 0 });
  assert.equal(twilio.texts.length, 0, 'nobody was alerted, so nobody is told');

  await sendAlert(watch);
  assert.deepEqual((await cancel()).body, { status: 'cancelled', contacts_told: 1, contacts_total: 1 });
  assert.match(twilio.texts.at(-1).body, /Ann Rider stopped the emergency alert/);
  await cancel();
  assert.equal(twilio.texts.length, 2);

  assert.equal((await sendAlert(watch)).code, 200);
  assert.equal(twilio.texts.length, 3);
  assert.equal((await cancel()).code, 502, 'a second stop within 10 minutes is not sent, and says so');
  assert.equal(twilio.texts.length, 3);
  later(11);
  assert.equal((await cancel()).code, 200);
});

test('a failed stop text says so and can be tried again', async () => {
  await contacts(SAM);
  await sendAlert(watch);
  twilio.failWith(SAM, null, 500);
  assert.equal((await cancel()).code, 502);
  twilio.failWith(SAM, undefined);
  assert.equal((await cancel()).code, 200);
});

test('contacts are still texted when the alert or the name cannot be saved or read', async () => {
  await contacts(SAM);
  net.brokenTable = 'emergency_alerts';
  let res = await sendAlert(watch);
  assert.deepEqual([res.code, res.body.stored], [200, false]);
  later(6);
  net.brokenTable = 'emergency_profiles';
  res = await sendAlert(watch);
  assert.equal(res.code, 200);
  assert.match(twilio.texts.at(-1).body, /A LiftForecast rider/);
});

test('a send that was cut off is retried after 30 seconds', async () => {
  await contacts(SAM);
  sql("UPDATE emergency_contacts SET text_state = 'sending', last_text_at = now()");
  assert.equal((await sendAlert(watch)).code, 502);
  later(1);
  assert.equal((await sendAlert(watch)).code, 200);
});

test('the watch is told before an alert whether anyone can be reached', async () => {
  assert.deepEqual(await status(), { state: 'paired', contacts: 0, reason: 'no_contacts' });
  await contacts(SAM);
  assert.deepEqual(await status(), { state: 'paired', contacts: 1, reason: null });
  stopTwilio();
  assert.deepEqual(await status(), { state: 'paired', contacts: 1, reason: 'texting_not_set_up' });
});
