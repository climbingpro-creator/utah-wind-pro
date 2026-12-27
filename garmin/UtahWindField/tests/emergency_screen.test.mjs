/**
 * Runs the real EmergencyView.mc / EmergencyDelegate.mc source under Node.
 *
 * The Connect IQ simulator needs Garmin's device files, which CI and cloud
 * machines don't have. These files use a small, JavaScript-like part of
 * Monkey C, so this harness rewrites the syntax, fakes the Toybox modules and
 * records what gets drawn. It checks screen logic only. It does not replace a
 * device build, the simulator or an on-watch check. No request leaves Node.
 *
 *   node --test garmin/UtahWindField/tests/emergency_screen.test.mjs
 *   SOURCE_DIR=/path/to/other/source node garmin/UtahWindField/tests/emergency_screen.test.mjs --report
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = resolve(process.env.SOURCE_DIR || join(HERE, '../source'));
const FAILURE_HEADLINE = 'NOT SENT - CALL 911';
const SUCCESS_HEADLINE = 'LOCATION SENT';

// ── Monkey C to JavaScript ─────────────────────────────────────

/** Relies on this folder's layout: classes at column 0, members indented by 4. */
function toJs(source) {
  const strings = [];
  const code = source
    .replace(/\r/g, '')
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*/g, (m) => (m.startsWith('//') ? '' : `@${strings.push(m) - 1}@`))
    .replace(/^using .*$/gm, '')
    .replace(/\s+as\s+[A-Z][\w.]*(?:<[^>]*>)?(?:\s+or\s+[A-Z][\w.]*)*/g, '')
    .replace(/:(\w+)\s*=>/g, '"$1":')
    .replace(/(@\d+@)\s*=>/g, '$1:')
    .replace(/\(:(\w+)\)/g, '("$1")')
    .replace(/\bself\b/g, 'this')
    .replace(/\.length\(\)/g, '.length')
    .replace(/\.size\(\)/g, '.length')
    .replace(/^ +(?:View|BehaviorDelegate)\.initialize\(\);$/gm, '');

  let owner = '';
  const lines = code.split('\n').map((line) => {
    let m;
    if ((m = /^(?:class|module) (\w+)(?: extends ([\w.]+))? \{/.exec(line))) {
      owner = m[1];
      return `function ${owner}(...args) { for (const f of ${owner}.fields) f.call(this); this.initialize?.(...args); }
        ${owner}.fields = []; Object.setPrototypeOf(${owner}.prototype, ${m[2] ?? 'Base'}.prototype);`;
    }
    if (/^\}/.test(line)) return '';
    // Monkey C resolves bare names against the instance; `with` does the same.
    if ((m = /^ {4}(?:hidden )?function (\w+)\(([^)]*)\)\s*\{(.*)$/.exec(line))) {
      return `${owner}.prototype.${m[1]} = function (${m[2]}) { with (this) {${m[3]}`;
    }
    if (/^ {4}\}/.test(line)) return '    } };';
    if ((m = /^ {4}(?:hidden )?(?:var|const) (\w+)\s*(?:=\s*(.*?))?;/.exec(line))) {
      return `${owner}.fields.push(function () { this.${m[1]} = ${m[2] ?? 'null'}; });`;
    }
    return line;
  });
  return lines.join('\n').replace(/@(\d+)@/g, (_, n) => strings[n]);
}

function loadApp({ accuracy = 4, phone = true } = {}) {
  const env = { accuracy, phone, requests: [], timers: [], drawn: [], pushed: [] };
  const LAT = 40.302;
  const LON = -111.881;
  const location = { toDegrees: () => [LAT, LON] };

  class Base {
    method(name) { return this[name].bind(this); }
  }
  class Dictionary {
    constructor(entries) { Object.assign(this, entries); }
    hasKey(key) { return Object.hasOwn(this, key); }
  }
  class Timer {
    constructor() { env.timers.push(this); this.running = false; }
    start(callback, ms, repeat) { Object.assign(this, { callback, ms, repeat, running: true }); }
    stop() { this.running = false; }
    fire() { if (!this.repeat) this.running = false; this.callback(); }
  }
  const named = (prefix) => new Proxy({}, { get: (_, key) => `${prefix}${String(key)}` });
  const toybox = {
    WatchUi: {
      View: Base,
      BehaviorDelegate: Base,
      Confirmation: class {},
      requestUpdate() {},
      pushView: (v) => env.pushed.push(v),
      SLIDE_IMMEDIATE: 0,
    },
    Graphics: named(''),
    Application: { getApp: () => ({ isRecording: true }) },
    System: {
      getTimer: () => 123456,
      getDeviceSettings: () => ({ phoneConnected: env.phone }),
      exit: () => env.pushed.push('exit'),
    },
    Activity: {
      getActivityInfo: () => ({
        currentLocation: env.accuracy > 0 ? location : null,
        currentLocationAccuracy: env.accuracy,
      }),
    },
    Position: {
      QUALITY_NOT_AVAILABLE: 0, QUALITY_LAST_KNOWN: 1, QUALITY_POOR: 2, QUALITY_USABLE: 3, QUALITY_GOOD: 4,
      getInfo: () => ({ accuracy: env.accuracy, position: env.accuracy > 0 ? location : null }),
    },
    Communications: {
      ...Object.fromEntries(['HTTP_REQUEST_METHOD_POST', 'REQUEST_CONTENT_TYPE_JSON',
        'HTTP_RESPONSE_CONTENT_TYPE_JSON'].map((k) => [k, k])),
      makeWebRequest: (url, body, _options, callback) => env.requests.push({
        url,
        body,
        reply: (code, data = null) => callback(code, data),
      }),
    },
    Timer: { Timer },
    Lang: { Dictionary },
    EndSessionConfirmDelegate: class {},
  };

  if (!Number.prototype.format) {
    Object.defineProperty(Number.prototype, 'format', {
      value(spec) {
        const digits = /%\.(\d)f/.exec(spec);
        return digits ? this.toFixed(Number(digits[1])) : String(Math.trunc(this));
      },
    });
    Object.defineProperty(Number.prototype, 'toFloat', { value() { return Number(this); } });
    Object.defineProperty(String.prototype, 'equals', { value(other) { return String(this) === other; } });
  }

  const load = (file) => {
    const path = join(SOURCE_DIR, file);
    return existsSync(path) ? toJs(readFileSync(path, 'utf8')) : '';
  };
  const { EmergencyView, EmergencyDelegate } = new Function('Base', ...Object.keys(toybox), `
    ${load('EmergencyStatus.mc').replace(/$/, '\n;')}
    if (typeof EmergencyStatus === 'function') EmergencyStatus = new EmergencyStatus();
    ${load('EmergencyReply.mc')}
    ${load('EmergencyView.mc')}
    ${load('EmergencyDelegate.mc')}
    return { EmergencyView, EmergencyDelegate };
  `)(Base, ...Object.values(toybox));

  const view = new EmergencyView();
  const delegate = new EmergencyDelegate(view);

  const dc = {
    color: null,
    getWidth: () => 260,
    getHeight: () => 260,
    getTextWidthInPixels: (text, font) => text.length * ({ FONT_MEDIUM: 17, FONT_SMALL: 14, FONT_TINY: 12 }[font] ?? 9),
    setColor(color) { this.color = color; },
    clear() { env.drawn = []; },
    fillRectangle() {},
    drawText(x, y, font, text) { env.drawn.push({ text, color: this.color }); },
  };
  return {
    env,
    view,
    delegate,
    Dictionary,
    screen() { view.onUpdate(dc); return env.drawn; },
    fireTimer(ms) {
      const timer = env.timers.find((t) => t.running && t.ms === ms);
      assert.ok(timer, `no running ${ms} ms timer`);
      timer.fire();
    },
    armAndSend() { this.screen(); delegate.onSelect(); delegate.onSelect(); return env.requests.at(-1); },
  };
}

// ── Scenarios ──────────────────────────────────────────────────

const ACCEPTED = { status: 'armed_and_sent', msg: 'Location received. Contacts alerted.' };
const FAILURES = [
  ['no phone (-104)', -104], ['timeout (-300)', -300], ['phone timeout (-2)', -2], ['server timeout (-3)', -3],
  ['BLE error (-1)', -1], ['unreadable reply (-400)', -400], ['unknown (0)', 0],
  ['bad request (400)', 400, { error: 'lat and lon are required' }], ['login refused (401)', 401, { error: 'Missing or malformed Authorization header' }],
  ['forbidden (403)', 403], ['not found (404)', 404], ['rate limited (429)', 429], ['server error (500)', 500], ['unavailable (503)', 503],
  ['200 with no body', 200], ['200 with text body', 200, '<html>'], ['200 with another status', 200, { status: 'queued' }],
  ['201 with accepted body', 201, ACCEPTED],
];

function body(app, value) {
  return value && typeof value === 'object' ? new app.Dictionary(value) : value ?? null;
}
const has = (screen, text) => screen.some((d) => d.text === text);
const hasRed = (screen, text) => screen.some((d) => d.text === text && d.color === 'COLOR_RED');

function failureResults() {
  return FAILURES.map(([name, code, data]) => {
    const app = loadApp();
    const request = app.armAndSend();
    try {
      request.reply(code, body(app, data));
    } catch (error) {
      return { name, falseSent: false, honest: false, crash: error.message };
    }
    const screen = app.screen();
    return { name, falseSent: has(screen, SUCCESS_HEADLINE), honest: hasRed(screen, FAILURE_HEADLINE) };
  });
}

function armedWithoutFix() {
  return [['no position', 0], ['last known only', 1]].map(([name, accuracy]) => {
    const app = loadApp({ accuracy });
    app.screen();
    app.delegate.onSelect();
    return { name, armed: app.view.getState() !== 0 };
  });
}

if (process.argv.includes('--report')) {
  const failures = failureResults();
  const fixes = armedWithoutFix();
  for (const r of failures) console.log(`${r.falseSent ? 'FALSE SENT' : r.honest ? 'not sent  ' : 'CRASH     '}  ${r.name}${r.crash ? `: ${r.crash}` : ''}`);
  for (const r of fixes) console.log(`${r.armed ? 'ARMED     ' : 'blocked   '}  ${r.name}`);
  console.log(`failures shown as "${SUCCESS_HEADLINE}": ${failures.filter((r) => r.falseSent).length}/${failures.length}`);
  console.log(`failures shown as red "${FAILURE_HEADLINE}": ${failures.filter((r) => r.honest).length}/${failures.length}`);
  console.log(`arms without a valid GPS fix: ${fixes.filter((r) => r.armed).length}/${fixes.length}`);
} else {
  for (const result of failureResults()) {
    test(`failure is shown as not sent: ${result.name}`, () => {
      assert.equal(result.crash, undefined);
      assert.equal(result.falseSent, false);
      assert.equal(result.honest, true);
    });
  }

  test('accepted reply shows LOCATION SENT and does not claim contacts were alerted', () => {
    const app = loadApp();
    app.armAndSend().reply(200, body(app, ACCEPTED));
    const screen = app.screen();
    assert.ok(has(screen, SUCCESS_HEADLINE));
    assert.ok(!has(screen, FAILURE_HEADLINE));
    assert.ok(!screen.some((d) => /contacts alerted/i.test(d.text)));
    assert.ok(screen.some((d) => /not confirmed/i.test(d.text)));
  });

  test('nothing is shown as sent before a reply arrives', () => {
    const app = loadApp();
    app.armAndSend();
    assert.ok(!app.screen().some((d) => /\bsent\b/i.test(d.text)));
  });

  test('no reply within 30 seconds is shown as not sent, and a late acceptance still counts', () => {
    const app = loadApp();
    const request = app.armAndSend();
    app.fireTimer(30000);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    request.reply(200, body(app, ACCEPTED));
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
  });

  for (const [name, accuracy] of [['no position', 0], ['last known only', 1]]) {
    test(`cannot arm without a valid GPS fix: ${name}`, () => {
      const app = loadApp({ accuracy });
      assert.ok(app.screen().some((d) => /no gps fix/i.test(d.text)), 'says why before arming');
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 0);
      const screen = app.screen();
      assert.ok(hasRed(screen, FAILURE_HEADLINE));
      assert.ok(screen.some((d) => /no gps fix/i.test(d.text)), 'says why after trying');
      assert.equal(app.env.requests.length, 0);
      app.env.accuracy = 3;
      assert.ok(!has(app.screen(), FAILURE_HEADLINE), 'clears once there is a fix');
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 1);
    });
  }

  test('a weak but current fix can still arm', () => {
    const app = loadApp({ accuracy: 2 });
    app.screen();
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 1);
  });

  test('cannot arm without a phone', () => {
    const app = loadApp({ phone: false });
    app.screen();
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 0);
    const screen = app.screen();
    assert.ok(hasRed(screen, FAILURE_HEADLINE));
    assert.ok(screen.some((d) => /no phone/i.test(d.text)));
  });

  test('phone lost after arming is shown as not sent, then retried', () => {
    const app = loadApp();
    app.screen();
    app.delegate.onSelect();
    app.env.phone = false;
    app.delegate.onSelect();
    app.env.requests.at(-1).reply(-104);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    app.env.phone = true;
    app.fireTimer(60000);
    app.env.requests.at(-1).reply(200, body(app, ACCEPTED));
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
  });

  test('a failed update after an accepted alert is shown as not sent', () => {
    const app = loadApp();
    app.armAndSend().reply(200, body(app, ACCEPTED));
    app.fireTimer(60000);
    app.env.requests.at(-1).reply(-300);
    const screen = app.screen();
    assert.ok(hasRed(screen, FAILURE_HEADLINE));
    assert.ok(!has(screen, SUCCESS_HEADLINE));
    assert.ok(has(screen, 'Accepted 1 of 2'));
  });

  test('updates never send a last-known position as if it were new', () => {
    const app = loadApp();
    app.armAndSend().reply(200, body(app, ACCEPTED));
    const before = { ...app.env.requests.at(-1).body };
    app.env.accuracy = 0;
    app.fireTimer(60000);
    const after = app.env.requests.at(-1).body;
    assert.deepEqual([after.lat, after.lon], [before.lat, before.lon]);
    assert.ok(app.screen().every((d) => d.text !== '0.00000, 0.00000'));
  });

  test('BACK stops the alert after a failure, and later replies are ignored', () => {
    const app = loadApp();
    app.armAndSend().reply(401);
    app.fireTimer(60000);
    const pending = app.env.requests.at(-1);
    app.delegate.onBack();
    assert.equal(app.view.getState(), 0);
    assert.ok(app.env.timers.every((t) => !t.running));
    pending.reply(200, body(app, ACCEPTED));
    assert.equal(app.view.getState(), 0);
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
    assert.equal(app.env.pushed.length, 0);
  });

  test('a late reply to a cancelled alert does not mark a new alert as sent', () => {
    const app = loadApp();
    const old = app.armAndSend();
    app.delegate.onBack();
    app.armAndSend();
    old.reply(200, body(app, ACCEPTED));
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
  });

  test('a late reply to an older attempt does not hide that the newest one timed out', () => {
    const app = loadApp();
    const first = app.armAndSend();
    app.fireTimer(60000);
    first.reply(200, body(app, ACCEPTED));
    app.fireTimer(30000);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
  });

  test('the request itself is unchanged', () => {
    const request = loadApp().armAndSend();
    assert.equal(request.url, 'https://liftforecast.com/api/emergency-location');
    assert.deepEqual(Object.keys(request.body).sort(), ['lat', 'lon', 'msg', 'ts', 'type']);
    assert.equal(request.body.type, 'KITE_EMERGENCY');
  });
}
