/**
 * Runs the real API handlers against the database started by run.sh.
 * Sign-in is faked. Any call to an address not listed here fails the test, so
 * nothing can reach production or a real phone.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

const REST = `http://127.0.0.1:${process.env.REST_PORT}`;
assert.ok(process.env.REST_PORT, 'Run these tests with: bash tests/watch-alert/run.sh');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
export function jwt(role, sub) {
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, sub })}`;
  return `${unsigned}.${createHmac('sha256', process.env.JWT_SECRET).update(unsigned).digest('base64url')}`;
}

for (const key of Object.keys(process.env)) {
  if (/^(TWILIO|UPSTASH|SUPABASE|EMERGENCY)_/.test(key)) delete process.env[key];
}
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role');

export const RIDERS = {
  ann: '00000000-0000-4000-8000-00000000000a',
  bob: '00000000-0000-4000-8000-00000000000b',
};

export const net = { unexpected: [], databaseDown: false, brokenTable: null };
const realFetch = globalThis.fetch;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.origin === 'http://supabase.test' && url.pathname === '/auth/v1/user') {
    const id = RIDERS[request.headers.get('authorization')?.replace('Bearer login-', '')];
    return id ? reply({ id, aud: 'authenticated' }) : reply({ message: 'invalid JWT' }, 401);
  }
  if (url.origin === 'http://supabase.test' && url.pathname.startsWith('/rest/v1/')) {
    const table = url.pathname.slice('/rest/v1/'.length);
    if (net.databaseDown || net.brokenTable === table) return reply({ message: 'database is down' }, 500);
    const hasBody = !['GET', 'HEAD'].includes(request.method);
    return realFetch(`${REST}/${table}${url.search}`, {
      method: request.method, headers: request.headers, body: hasBody ? await request.text() : undefined,
    });
  }
  if (net.extra) {
    const handled = await net.extra(url, request);
    if (handled) return handled;
  }
  net.unexpected.push(request.url);
  throw new Error(`Unexpected network call: ${request.url}`);
};

/** Runs SQL as the database owner and returns rows. */
export function sql(query) {
  const out = execFileSync(process.env.PSQL, ['-qXAt', '-v', 'ON_ERROR_STOP=1', '-c', query], { encoding: 'utf8' }).trim();
  return out ? out.split('\n') : [];
}
export function sqlFile(path) {
  execFileSync(process.env.PSQL, ['-qX', '-v', 'ON_ERROR_STOP=1', '-f', path], { stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Reads or writes a table the way a browser would, with the public key or a user's login. */
export function asClient(role, table, { sub, method = 'GET', body } = {}) {
  return realFetch(`${REST}/${table}`, {
    method,
    headers: { authorization: `Bearer ${jwt(role, sub)}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
}

export function reset() {
  Object.assign(net, { unexpected: [], databaseDown: false, brokenTable: null, extra: null });
  sql(`TRUNCATE auth.users CASCADE; TRUNCATE emergency_alerts;
    INSERT INTO auth.users (id) VALUES ('${RIDERS.ann}'), ('${RIDERS.bob}');`);
}

export async function call(handlerPath, { method = 'POST', auth, body, headers = {} } = {}) {
  const { default: handler } = await import(`../../api/${handlerPath}.js`);
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.code = code; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
  await handler({ method, headers: { ...headers, ...(auth && { authorization: `Bearer ${auth}` }) }, body, query: {} }, res);
  return res;
}

export const DEVICE = '3f9c1ab27d'.repeat(4);
export const POSITION = { lat: 40.302, lon: -111.881 };

export async function startPairing(device = DEVICE) {
  const res = await call('watch-pair', { body: { action: 'start', device } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  return res.body;
}
export async function pairWatch(rider = 'ann', device = DEVICE) {
  const { token, code } = await startPairing(device);
  const res = await call('garmin-link', { auth: `login-${rider}`, body: { pair_code: code } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  return token;
}
export const watchState = async (token) => (await call('watch-pair', { auth: token, body: { action: 'status' } })).body.state;
export const sendAlert = (auth, body = {}) => call('emergency-location', {
  auth, body: { ...POSITION, ts: 1, type: 'KITE_EMERGENCY', msg: 'Rider needs assistance', ...body },
});
