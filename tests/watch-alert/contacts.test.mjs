import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addContact, asClient, call, contactsApi as api, fakeTwilio, net, reset, RIDERS, sql, stopTwilio,
} from './harness.mjs';

let twilio;
beforeEach(() => { reset(); twilio = fakeTwilio(); });
afterEach(() => { stopTwilio(); assert.deepEqual(net.unexpected, []); });

const FRIEND = { name: 'Sam Lee', phone: '(801) 555-0123', agreed: true };
const codeIn = (text) => text.body.match(/\b\d{6}\b/)[0];
async function invited(rider = 'ann') {
  await api('name', { name: 'Ann Rider' }, rider);
  return (await api('invite', {}, rider)).body.token;
}
const states = async (rider = 'ann') => (await api('list', {}, rider)).body.contacts.map((c) => c.state);

test('nothing is texted until the friend agrees on the page, then they confirm with a code', async () => {
  const token = await invited();
  const view = await api('view', { token });
  assert.equal(view.body.rider_name, 'Ann Rider');
  assert.equal(twilio.texts.length, 0, 'inviting and viewing text nobody');

  assert.equal((await api('agree', { token, ...FRIEND })).code, 200);
  assert.equal(twilio.texts.length, 1);
  assert.equal(twilio.texts[0].to, '+18015550123');
  assert.match(twilio.texts[0].body, /^LiftForecast: .*Ann Rider.*STOP/);
  assert.deepEqual(await states(), ['invited'], 'not a contact until the code is entered');

  assert.equal((await api('confirm', { token, code: codeIn(twilio.texts[0]) })).code, 200);
  const { contacts } = (await api('list', {}, 'ann')).body;
  assert.deepEqual(contacts.map(({ id: _id, ...c }) => c), [{ name: 'Sam Lee', phone_end: '0123', state: 'ready' }]);
  assert.equal(sql('SELECT consent_text FROM emergency_contacts')[0], view.body.consent_text, 'the agreed wording is kept');
  assert.equal((await api('view', { token })).code, 404, 'the link works once');
});

test('without agreement, a real name or a US/Canada number, nothing is texted', async () => {
  const token = await invited();
  for (const change of [
    { agreed: false }, { agreed: undefined }, { agreed: 'true' }, { phone: '+44 20 7946 0958' }, { phone: '555' },
    { phone: '876 555 0123' }, { phone: '+1 809 555 0123' }, { phone: '1-242-555-0123' }, { phone: '787 555 0123' },
    { phone: '900 555 0123' }, { phone: '800 555 0123' }, { phone: '500 555 0123' }, { phone: '+47 901 23 456 78' },
    { name: '' }, { name: 'Win at evil.com' }, { name: 'http://x' }, { name: 'Call 8015550000' },
  ]) {
    assert.equal((await api('agree', { token, ...FRIEND, ...change })).code, 400, JSON.stringify(change));
  }
  assert.equal(twilio.texts.length, 0);
});

test('a wrong, expired or removed link shows nothing and texts nobody', async () => {
  const token = await invited();
  const flipped = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
  for (const bad of [undefined, '', flipped, { a: 1 }]) assert.equal((await api('view', { token: bad })).code, 404);
  assert.equal(sql(`SELECT count(*) FROM emergency_contacts WHERE invite_hash = '${token}'`)[0], '0', 'only a hash is stored');

  sql("UPDATE emergency_contacts SET invite_expires_at = now() - interval '1 second'");
  for (const action of ['view', 'agree', 'confirm']) {
    assert.equal((await api(action, { token, ...FRIEND, code: '123456' })).code, 404, action);
  }
  assert.deepEqual(await states(), ['expired']);

  const removed = await invited();
  const { contacts } = (await api('list', {}, 'ann')).body;
  await api('remove', { id: contacts[0].id }, 'ann');
  assert.equal((await api('view', { token: removed })).code, 404);
  assert.equal(twilio.texts.length, 0);
});

test('guessing the code stops after 5 tries, even at the same moment', async () => {
  const token = await invited();
  await api('agree', { token, ...FRIEND });
  const right = codeIn(twilio.texts[0]);
  const wrong = right === '000000' ? '000001' : '000000';
  await Promise.all(Array.from({ length: 20 }, () => api('confirm', { token, code: wrong })));
  for (let i = 0; i < 5; i++) await api('confirm', { token, code: wrong });
  assert.equal(sql('SELECT code_tries FROM emergency_contacts')[0], '5');
  assert.equal((await api('confirm', { token, code: right })).code, 400);
  assert.deepEqual(await states(), ['invited']);
});

test('an old code stops working when it expires or the number changes', async () => {
  const token = await invited();
  await api('agree', { token, ...FRIEND });
  await api('agree', { token, ...FRIEND, phone: '8015550199' });
  assert.equal((await api('confirm', { token, code: codeIn(twilio.texts[0]) })).code, 400);
  sql("UPDATE emergency_contacts SET code_expires_at = now() - interval '1 second'");
  assert.equal((await api('confirm', { token, code: codeIn(twilio.texts[1]) })).code, 400);
});

test('one number gets at most 3 codes a day, from any riders, even at the same moment', async () => {
  const tokens = [await invited('ann'), await invited('bob')];
  await Promise.all(Array.from({ length: 10 }, (_, i) => api('agree', { token: tokens[i % 2], ...FRIEND })));
  assert.ok(twilio.texts.length <= 3, `${twilio.texts.length} texts`);
});

test('a Canadian number can join', async () => {
  const token = await invited();
  assert.equal((await api('agree', { token, ...FRIEND, phone: '+1 (416) 555-0123' })).code, 200);
  assert.equal(twilio.texts[0].to, '+14165550123');
});

test("deleting the rider's account does not reset a number's daily count", async () => {
  const token = await invited('ann');
  for (let i = 0; i < 3; i++) assert.equal((await api('agree', { token, ...FRIEND })).code, 200);
  sql(`DELETE FROM auth.users WHERE id = '${RIDERS.ann}'`);
  const next = await invited('bob');
  assert.equal((await api('agree', { token: next, ...FRIEND })).code, 429);
  assert.equal(twilio.texts.length, 3);
  assert.ok(!sql('SELECT phone_hash FROM emergency_code_requests').some((hash) => hash.includes('8015550123')));

  sql("UPDATE emergency_code_requests SET created_at = created_at - interval '25 hours'");
  assert.equal((await api('agree', { token: next, ...FRIEND })).code, 200, 'the count lasts a day');
  assert.equal(sql('SELECT count(*) FROM emergency_code_requests')[0], '1', 'and old entries are deleted');
});

test('one rider can cause at most 10 codes a day', async () => {
  const token = await invited();
  for (let i = 0; i < 14; i++) await api('agree', { token, ...FRIEND, phone: `80155501${10 + i}` });
  assert.equal(twilio.texts.length, 10);
});

test('up to 3 contacts, and a name is needed first', async () => {
  assert.equal((await api('invite', {}, 'ann')).code, 400);
  await api('name', { name: 'Ann Rider' }, 'ann');
  const codes = (await Promise.all(Array.from({ length: 6 }, () => api('invite', {}, 'ann')))).map((r) => r.code);
  assert.ok(codes.filter((c) => c === 200).length <= 3);
  while ((await states()).length < 3) assert.equal((await api('invite', {}, 'ann')).code, 200);
  assert.equal((await api('invite', {}, 'ann')).code, 400);
});

test('the same number cannot be added twice for one rider', async () => {
  await addContact(twilio, 'ann', FRIEND.phone);
  const token = await invited();
  await api('agree', { token, ...FRIEND });
  assert.equal((await api('confirm', { token, code: codeIn(twilio.texts.at(-1)) })).code, 409);
});

test('someone who sent STOP then START can rejoin without the rider removing them', async () => {
  for (const phone of [FRIEND.phone, '+18015550102', '+18015550103']) await addContact(twilio, 'ann', phone);
  sql("UPDATE emergency_contacts SET opted_out_at = now() WHERE phone = '+18015550123'");
  const res = await api('invite', {}, 'ann');
  assert.equal(res.code, 200, 'an opted-out contact takes no place');
  const { token } = res.body;
  assert.equal((await api('agree', { token, ...FRIEND })).code, 200);
  assert.equal((await states()).filter((s) => s === 'opted_out').length, 1, 'still opted out until the code is entered');
  assert.equal((await api('confirm', { token, code: codeIn(twilio.texts.at(-1)) })).code, 200);
  assert.deepEqual(await states(), ['ready', 'ready', 'ready']);
  assert.equal((await api('invite', {}, 'ann')).code, 400, 'and takes a place again');
});

test("riders can't see or remove each other's contacts, and need to sign in", async () => {
  await addContact(twilio, 'ann');
  const { id } = (await api('list', {}, 'ann')).body.contacts[0];
  assert.deepEqual(await states('bob'), []);
  await api('remove', { id }, 'bob');
  assert.deepEqual(await states('ann'), ['ready']);
  for (const action of ['list', 'name', 'invite', 'remove']) assert.equal((await api(action, { id })).code, 401, action);
  assert.equal((await call('emergency-contacts', { body: { action: 'constructor' } })).code, 400);
});

test("the public key and other riders' logins can't read or write the tables", async () => {
  await addContact(twilio, 'ann');
  for (const table of ['emergency_contacts', 'emergency_profiles', 'emergency_texts', 'emergency_code_requests']) {
    for (const [role, sub] of [['anon'], ['authenticated', RIDERS.bob], ['authenticated', RIDERS.ann]]) {
      assert.ok((await asClient(role, table, { sub })).status >= 400, `${role} read ${table}`);
      assert.ok((await asClient(role, table, { sub, method: 'POST', body: { user_id: RIDERS.ann } })).status >= 400);
    }
  }
});

test('a refused code text says so, and a number that sent STOP is told to send START', async () => {
  const token = await invited();
  twilio.failWith('+18015550123', 21211);
  assert.equal((await api('agree', { token, ...FRIEND })).code, 502);
  twilio.failWith('+18015550123', 21610);
  const res = await api('agree', { token, ...FRIEND });
  assert.equal(res.code, 409);
  assert.match(res.body.error, /START/);
});

test('with no text service, contacts cannot be invited or agree', async () => {
  const token = await invited();
  stopTwilio();
  assert.equal((await api('invite', {}, 'ann')).code, 503);
  assert.equal((await api('agree', { token, ...FRIEND })).code, 503);
  assert.equal((await api('list', {}, 'ann')).body.texting_ready, false);
});

test("deleting an account deletes its contacts, texts and alert locations", async () => {
  await addContact(twilio, 'ann');
  sql(`INSERT INTO emergency_alerts (user_id, latitude, longitude, alert_type) VALUES ('${RIDERS.ann}', 40, -111, 'x')`);
  sql(`DELETE FROM auth.users WHERE id = '${RIDERS.ann}'`);
  for (const table of ['emergency_contacts', 'emergency_profiles', 'emergency_texts', 'emergency_alerts']) {
    assert.equal(sql(`SELECT count(*) FROM ${table}`)[0], '0', table);
  }
});

// Last, because the limiter keeps its Redis connection for the rest of this file.
test("the friend's IP address never reaches Redis as it is", async () => {
  Object.assign(process.env, { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'fake' });
  const sent = [];
  net.extra = async (url, request) => {
    if (url.hostname !== 'redis.test') return null;
    sent.push(await request.text());
    return new Response('down', { status: 500 });
  };
  try {
    const res = await call('emergency-contacts', {
      headers: { 'x-forwarded-for': '203.0.113.77, 10.0.0.1' }, body: { action: 'view', token: 'x' },
    });
    assert.equal(res.code, 404);
    assert.ok(sent.some((body) => body.includes('contact-join:')), 'the limit was checked');
    assert.ok(!sent.some((body) => body.includes('203.0.113')), sent[0]);
  } finally {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  }
});
