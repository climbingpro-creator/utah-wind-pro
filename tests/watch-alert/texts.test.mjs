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
    ...[null, new Date('2026-12-27T17:58:00Z')].map((fixAt) => alertText({ rider, lat: -40.302, lon: -111.88112, fixAt, isUpdate: true, now: new Date('2026-12-27T17:59:00Z') })),
    cancelText({ rider }),
    codeText({ rider, code: '123456' }),
  ]) {
    assert.match(text, /^[\x20-\x7e]+$/);
    assert.ok(text.length <= 306, `${text.length}: ${text}`);
  }
});

test('the text gives Utah time', () => {
  const text = alertText({ rider: 'Ann', lat: 40.3, lon: -111.8, fixAt: new Date('2026-07-01T20:05:00Z') });
  assert.match(text, /-111\.80000 at Jul 1, 2:05 PM MDT\./);
});

test('without a usable age, the alert goes out and says the position may be old', async () => {
  await contacts(SAM);
  const odd = [undefined, null, -1, 1.5, 86_401, 1e12, '30', true, [30], {}];
  for (const extra of [{ fix: true }, ...odd.map((fix_age) => ({ fix: false, fix_age }))]) {
    assert.equal((await sendAlert(watch, extra)).code, 200, JSON.stringify(extra));
    const { body } = twilio.texts.at(-1);
    assert.match(body, /Last known location .*: 40\.30200, -111\.88100\. It may be old\. Sent /, JSON.stringify(extra));
    later(6);
  }
  assert.equal(twilio.texts.length, 11);
});

test("with the age, the text gives the position's own time and not the sending time", async () => {
  await contacts(SAM);
  const minute = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    .format(ms).replace(/[^\x20-\x7e]/g, ' ');
  for (const [fix, fix_age] of [[true, 0], [false, 0], [false, 720], [false, 86_400]]) {
    const before = minute(Date.now() - fix_age * 1000);
    await sendAlert(watch, { fix, fix_age });
    const after = minute(Date.now() - fix_age * 1000);
    const { body } = twilio.texts.at(-1);
    assert.ok([before, after].some((time) => body.includes(`-111.88100 at ${time} M`)), `${fix_age}: ${body}`);
    assert.doesNotMatch(body, /may be old|Sent/);
    later(6);
  }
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

test('a text the service never answers uses up the limit and is never reported as sent', async () => {
  await contacts(SAM);
  twilio.failWith(SAM, 'no answer');
  for (let i = 0; i < 10; i++) {
    const res = await sendAlert(watch, { type: i ? 'KITE_EMERGENCY_UPDATE' : 'KITE_EMERGENCY' });
    assert.equal(res.code, 502);
    assert.deepEqual(res.body, {
      status: 'not_sent', reason: 'texts_unanswered', stored: true, contacts_accepted: 0, contacts_total: 1, contacts_unanswered: 1,
    });
    later(1);
  }
  assert.equal(twilio.texts.length, 2);
  assert.deepEqual(sql('SELECT DISTINCT accepted IS NULL, error_code FROM emergency_texts WHERE kind = \'alert\''), ['t|timeout']);
  later(6);
  twilio.failWith(SAM, undefined);
  assert.equal((await sendAlert(watch)).code, 200, 'an answered text counts again');
});

test('one unanswered contact does not hide one who was reached', async () => {
  await contacts(SAM, KIM);
  twilio.failWith(KIM, 'no answer');
  const { code, body } = await sendAlert(watch);
  assert.deepEqual([code, body.contacts_accepted, body.contacts_total, body.contacts_unanswered], [200, 1, 2, 1]);
});

for (const [http, texts] of [[502, 1], [504, 1], [500, 0], [503, 0]]) {
  test(`HTTP ${http} from the text service ${texts ? 'may mean it went out' : 'is a refusal'}`, async () => {
    await contacts(SAM);
    twilio.failWith(SAM, null, http);
    assert.equal((await sendAlert(watch)).code, 502);
    twilio.failWith(SAM, undefined);
    assert.equal((await sendAlert(watch)).code, texts ? 502 : 200);
    assert.equal((await cancel()).body.contacts_total, 1);
  });
}

test('stopping reaches a contact whose alert text was never answered', async () => {
  await contacts(SAM);
  twilio.failWith(SAM, 'no answer');
  await sendAlert(watch);
  twilio.failWith(SAM, undefined);
  assert.deepEqual((await cancel()).body, { status: 'cancelled', contacts_told: 1, contacts_total: 1 });
  assert.match(twilio.texts.at(-1).body, /stopped the emergency alert/);
  assert.equal((await sendAlert(watch)).code, 200, 'a new alert texts at once');
});

test('a retry that is refused does not forget the earlier unanswered text', async () => {
  await contacts(SAM);
  twilio.failWith(SAM, 'no answer');
  await sendAlert(watch);
  later(6);
  twilio.failWith(SAM, 21211);
  await sendAlert(watch);
  twilio.failWith(SAM, undefined);
  assert.equal((await cancel()).body.contacts_told, 1);
});

test('an unanswered stop text is not reported as told, and is not repeated for 10 minutes', async () => {
  await contacts(SAM);
  await sendAlert(watch);
  twilio.failWith(SAM, 'no answer');
  for (let i = 0; i < 3; i++) assert.equal((await cancel()).code, 502);
  assert.equal(twilio.texts.length, 2);
  later(11);
  twilio.failWith(SAM, undefined);
  assert.equal((await cancel()).code, 200);
});

test('an alert stopped while its text is still going out does not hold back the next alert', async () => {
  await contacts(SAM);
  const respond = net.extra;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  net.extra = async (...args) => { const answer = await respond(...args); await held; return answer; };
  const first = sendAlert(watch);
  while (!twilio.texts.length) await new Promise((resolve) => { setTimeout(resolve, 5); });
  net.extra = respond;
  assert.equal((await cancel()).body.contacts_told, 1);
  release();
  await first;
  assert.equal((await sendAlert(watch)).code, 200);
  assert.deepEqual(twilio.texts.map((t) => /stopped/.test(t.body)), [false, true, false]);
});

/** Holds texts to this phone that match, before they go out. Await reached, then call release. */
function holdText(phone, pattern) {
  const respond = net.extra;
  let release;
  let arrived;
  const held = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrived = resolve; });
  net.extra = async (url, request) => {
    const form = new URLSearchParams(await request.clone().text());
    if (form.get('To') === phone && pattern.test(form.get('Body'))) { arrived(); await held; }
    return respond(url, request);
  };
  return { reached, release };
}
const update = () => sendAlert(watch, { type: 'KITE_EMERGENCY_UPDATE' });
const kinds = (phone) => twilio.texts.filter((t) => t.to === phone).map((t) => (/stopped/.test(t.body) ? 'stopped' : 'help'));

for (const [name, failure, stopCode] of [['slow', undefined, 200], ['slow and never answered', 'no answer', 502]]) {
  test(`a stop text that is ${name} does not stay the newest after the rider sends again`, async () => {
    await contacts(SAM, KIM);
    await sendAlert(watch);
    const stop = holdText(SAM, /stopped/);
    const stopping = cancel();
    await stop.reached;
    while (kinds(KIM).length < 2) await new Promise((resolve) => { setTimeout(resolve, 5); });
    assert.equal((await sendAlert(watch)).code, 200);
    twilio.failWith(SAM, failure);
    stop.release();
    assert.equal((await stopping).code, stopCode);
    twilio.failWith(SAM, undefined);
    assert.deepEqual(kinds(SAM), ['help', 'help', 'stopped']);

    for (let i = 0; i < 4; i++) {
      const { code, body } = await update();
      assert.deepEqual([code, body.contacts_accepted], [200, 2]);
      later(1);
    }
    assert.deepEqual(kinds(SAM), ['help', 'help', 'stopped', 'help'], 'corrected once, then the 5 minutes hold');
    assert.deepEqual(kinds(KIM), ['help', 'stopped', 'help'], 'Kim was in the right order, so she gets no extra text');
    later(11);
    assert.equal((await cancel()).body.contacts_told, 2, 'both still hear when the alert really stops');
  });
}

for (const [name, failure] of [['accepted', undefined], ['never answered', 'no answer']]) {
  test(`a new alert still being sent when the stop text goes out, then ${name}, is repeated at once`, async () => {
    await contacts(SAM);
    await sendAlert(watch);
    const stop = holdText(SAM, /stopped/);
    const stopping = cancel();
    await stop.reached;
    const help = holdText(SAM, /needs help/);
    const sending = sendAlert(watch);
    await help.reached;
    stop.release();
    assert.equal((await stopping).code, 200);
    twilio.failWith(SAM, failure);
    help.release();
    assert.equal((await sending).code, failure ? 502 : 200);
    twilio.failWith(SAM, undefined);
    assert.deepEqual(sql('SELECT told FROM emergency_contacts'), ['t'], 'a stop now would still reach them');
    assert.equal((await update()).code, 200);
    assert.deepEqual(kinds(SAM), ['help', 'stopped', 'help', 'help']);
  });
}

test('a refused stop text does not cause an extra alert text', async () => {
  await contacts(SAM);
  await sendAlert(watch);
  const stop = holdText(SAM, /stopped/);
  const stopping = cancel();
  await stop.reached;
  await sendAlert(watch);
  twilio.failWith(SAM, null, 500);
  stop.release();
  assert.equal((await stopping).code, 502);
  twilio.failWith(SAM, undefined);
  assert.equal((await update()).code, 200);
  assert.deepEqual(kinds(SAM), ['help', 'help']);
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

test('a contact who opted out stays in the count, so the rider can see it', async () => {
  await contacts(SAM, KIM);
  twilio.failWith(KIM, 21610);
  for (let i = 0; i < 2; i++) {
    const { code, body } = await sendAlert(watch);
    assert.equal(code, 200);
    assert.deepEqual([body.contacts_accepted, body.contacts_total, body.contacts_opted_out], [1, 2, 1]);
  }
  assert.deepEqual(await status(), { state: 'paired', contacts: 1, reason: null, opted_out: 1 });
});

test('a contact who opts out after an alert is reported as not told that it stopped', async () => {
  await contacts(SAM);
  await sendAlert(watch);
  twilio.failWith(SAM, 21610);
  for (let i = 0; i < 2; i++) {
    const { code, body } = await cancel();
    assert.deepEqual([code, body.contacts_told, body.contacts_total], [502, 0, 1]);
  }
  later(24 * 60 + 1);
  assert.equal((await cancel()).code, 200, 'the next day it no longer counts');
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

test('a contact who was told it stopped is not told again later', async () => {
  await contacts(SAM);
  await sendAlert(watch);
  await cancel();
  later(11);
  assert.deepEqual((await cancel()).body, { status: 'cancelled', contacts_told: 0, contacts_total: 0 });
  assert.equal(twilio.texts.length, 2);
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

test('a send that was cut off may have gone out, so it is retried after 5 minutes', async () => {
  await contacts(SAM);
  sql("UPDATE emergency_contacts SET text_state = 'sending', last_text_at = now()");
  assert.equal((await sendAlert(watch)).code, 502);
  later(4);
  assert.equal((await sendAlert(watch)).code, 502);
  assert.equal(twilio.texts.length, 0);
  later(2);
  assert.equal((await sendAlert(watch)).code, 200);
});

test("a text whose result can't be saved is not sent again for 5 minutes", async () => {
  await contacts(SAM);
  const respond = net.extra;
  net.extra = async (...args) => { const answer = await respond(...args); net.brokenTable = 'emergency_contacts'; return answer; };
  assert.equal((await sendAlert(watch)).code, 200);
  net.brokenTable = null;
  net.extra = respond;
  later(1);
  await sendAlert(watch);
  assert.equal(twilio.texts.length, 1);
  assert.equal((await cancel()).body.contacts_told, 1);
});

test('the watch is told before an alert whether anyone can be reached', async () => {
  assert.deepEqual(await status(), { state: 'paired', contacts: 0, reason: 'no_contacts' });
  await contacts(SAM);
  assert.deepEqual(await status(), { state: 'paired', contacts: 1, reason: null });
  stopTwilio();
  assert.deepEqual(await status(), { state: 'paired', contacts: 1, reason: 'texting_not_set_up' });
});
