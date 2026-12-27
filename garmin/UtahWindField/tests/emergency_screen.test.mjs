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
    .replace(/\.invoke\(/g, '(')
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

const PAIRED = { state: 'paired', contacts: 2, reason: null };

const FONT_WIDTHS = { FONT_MEDIUM: 17, FONT_SMALL: 14, FONT_TINY: 12, FONT_XTINY: 9 };
const textWidth = (text, font) => text.length * FONT_WIDTHS[font];

/** `link` is the server's answer to the first check; null leaves it unanswered. */
function loadApp({ accuracy = 4, phone = true, connection = phone, token = 'wt_test', link = PAIRED, storage = {} } = {}) {
  const env = {
    now: 123456, accuracy, phone, connection, all: [], timers: [], drawn: [], pushed: [], recording: true, stale: true, device: 'device-id',
    storage: { ...(token && { alert_token: token }), ...storage },
  };
  // The session's hazard check keeps one of Garmin's 3 timers.
  const timersFree = () => 3 - 1 - env.timers.filter((t) => t.running).length;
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
  const kind = (type) => class { static [Symbol.hasInstance](value) { return typeof value === type; } };
  class Timer {
    constructor() { env.timers.push(this); this.running = false; }
    start(callback, ms, repeat) {
      assert.ok(this.running || timersFree() > 0, 'Too Many Timers Error');
      Object.assign(this, { callback, ms, repeat, running: true });
    }
    stop() { this.running = false; }
    fire() { if (!this.repeat) this.running = false; this.callback(); }
  }
  const named = (prefix) => new Proxy({}, { get: (_, key) => `${prefix}${String(key)}` });
  const toybox = {
    WatchUi: {
      View: Base,
      BehaviorDelegate: Base,
      Confirmation: class {},
      requestUpdate() { env.stale = true; },
      pushView: (v) => env.pushed.push(v),
      SLIDE_IMMEDIATE: 0,
    },
    Graphics: named(''),
    Application: {
      getApp: () => ({ isRecording: env.recording }),
      Storage: {
        getValue: (key) => env.storage[key] ?? null,
        setValue: (key, value) => { env.storage[key] = value; },
        deleteValue: (key) => { delete env.storage[key]; },
      },
    },
    System: {
      getTimer: () => env.now,
      getDeviceSettings: () => ({
        phoneConnected: env.phone, connectionAvailable: env.connection, uniqueIdentifier: env.device,
      }),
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
      makeWebRequest: (url, body, options, callback) => env.all.push({
        url,
        body,
        auth: options.headers.Authorization,
        type: options.headers['Content-Type'],
        reply(code, data = null) {
          assert.ok(!this.answered, 'a request is answered once');
          this.answered = true;
          callback(code, data && typeof data === 'object' ? new Dictionary(data) : data);
        },
      }),
    },
    Timer: { Timer },
    Lang: { Dictionary, Number: kind('number'), String: kind('string') },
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
    ${load('WatchLink.mc')}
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
    getTextWidthInPixels: textWidth,
    setColor(color) { this.color = color; },
    clear() { env.drawn = []; },
    fillRectangle() {},
    drawText(x, y, font, text) { env.drawn.push({ text, color: this.color, y, font }); },
  };
  const app = {
    env,
    view,
    delegate,
    /** Like the watch, redraws only when the app asked for it. */
    screen() {
      if (env.stale) { env.stale = false; view.onUpdate(dc); }
      return env.drawn;
    },
    /** Changes GPS or connection. The app redraws on each GPS event. */
    set(changes) { Object.assign(env, changes, { stale: true }); },
    texts() { return this.screen().map((d) => d.text); },
    alerts: () => env.all.filter((q) => q.url.endsWith('/emergency-location')),
    link: () => env.all.filter((q) => q.url.endsWith('/watch-pair')).at(-1),
    /** Lets seconds pass on whatever repeating 1-second timer is running. */
    wait(seconds) {
      for (let i = 0; i < seconds; i++) {
        env.now += 1000;
        env.timers.filter((t) => t.running && t.ms === 1000).forEach((t) => t.fire());
      }
    },
    armAndSend() { this.screen(); delegate.onSelect(); delegate.onSelect(); return this.alerts().at(-1); },
  };
  view.onShow?.();
  if (link) app.link()?.reply(200, link);
  return app;
}

// ── Scenarios ──────────────────────────────────────────────────

const ACCEPTED = { status: 'armed_and_sent', stored: true, contacts_accepted: 2, contacts_total: 2 };
const CANCELLED = { status: 'cancelled', contacts_told: 2, contacts_total: 2 };
const FAILURES = [
  ['no phone (-104)', -104], ['timeout (-300)', -300], ['phone timeout (-2)', -2], ['server timeout (-3)', -3],
  ['BLE error (-1)', -1], ['unreadable reply (-400)', -400], ['unknown (0)', 0],
  ['bad request (400)', 400, { error: 'A valid lat and lon are required' }], ['not paired (401)', 401, { error: 'Watch not paired' }],
  ['forbidden (403)', 403], ['not found (404)', 404], ['no contacts (409)', 409, { status: 'not_sent', reason: 'no_contacts' }],
  ['rate limited (429)', 429], ['server error (500)', 500],
  ['texts refused (502)', 502, { status: 'not_sent', reason: 'texts_not_accepted' }],
  ['no text service (503)', 503, { status: 'not_sent', reason: 'texting_not_set_up' }],
  ['200 with no body', 200], ['200 with text body', 200, '<html>'], ['200 with another status', 200, { ...ACCEPTED, status: 'queued' }],
  ['200 with no contact count', 200, { status: 'armed_and_sent' }], ['200 with 0 contacts', 200, { ...ACCEPTED, contacts_accepted: 0 }],
  ['200 with the count as text', 200, { ...ACCEPTED, contacts_accepted: '2' }],
  ['201 with accepted body', 201, ACCEPTED],
];

const has = (screen, text) => screen.some((d) => d.text === text);
const hasRed = (screen, text) => screen.some((d) => d.text === text && d.color === 'COLOR_RED');

function failureResults() {
  return FAILURES.map(([name, code, data]) => {
    const app = loadApp();
    const request = app.armAndSend();
    try {
      request.reply(code, data);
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

  for (const [code, reason] of [
    [-104, 'No phone connection'], [-2, 'No reply in time'], [-3, 'No reply in time'], [-300, 'No reply in time'], [-1, 'Send failed (-1)'],
    [200, "Server didn't confirm"], [401, 'Watch not paired'], [409, 'No emergency contacts'], [429, 'Too many alerts'],
    [500, 'Server error (500)'], [502, 'Texts not accepted'], [503, 'Texting unavailable'],
  ]) {
    test(`says why it was not sent: ${code}`, () => {
      const app = loadApp();
      app.armAndSend().reply(code);
      const screen = app.texts();
      for (const line of [reason, '40.30200, -111.88100', 'Accepted 0 of 1', 'Retrying every 60s', 'BACK = stop']) {
        assert.ok(screen.includes(line), `${line} in ${screen}`);
      }
    });
  }

  test('an accepted alert shows how many contacts were texted, and that delivery is not confirmed', () => {
    const app = loadApp();
    app.armAndSend().reply(200, { ...ACCEPTED, contacts_accepted: 1 });
    const screen = app.screen();
    assert.ok(!has(screen, FAILURE_HEADLINE));
    assert.ok(screen.some((d) => d.text === SUCCESS_HEADLINE && d.color === 'COLOR_GREEN'));
    for (const line of ['Texted 1 of 2 contacts', 'Delivery not confirmed', 'In danger? Call 911', '40.30200, -111.88100', 'BACK = stop']) {
      assert.ok(has(screen, line), line);
    }
  });

  test('nothing is shown as sent before a reply arrives', () => {
    const app = loadApp();
    app.armAndSend();
    assert.ok(app.texts().includes('SENDING...'));
    assert.ok(!app.texts().some((text) => /\bsent\b/i.test(text)));
  });

  test('the countdown sends by itself after 3 seconds, and BACK stops it with nothing sent', () => {
    const app = loadApp();
    app.screen();
    app.delegate.onSelect();
    for (const left of ['3', '2', '1']) {
      assert.ok(app.texts().includes(left));
      assert.equal(app.alerts().length, 0);
      app.wait(1);
    }
    assert.equal(app.alerts().length, 1);

    const stopped = loadApp();
    stopped.screen();
    stopped.delegate.onSelect();
    stopped.delegate.onBack();
    stopped.wait(10);
    assert.equal(stopped.view.getState(), 0);
    assert.equal(stopped.alerts().length, 0);
  });

  test('no reply within 30 seconds is shown as not sent, and a late acceptance still counts', () => {
    const app = loadApp();
    const request = app.armAndSend();
    app.wait(29);
    assert.ok(!has(app.screen(), FAILURE_HEADLINE));
    app.wait(1);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.ok(has(app.screen(), 'No reply in time'));
    request.reply(200, ACCEPTED);
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
  });

  test('an answered alert does not time out later', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.wait(45);
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
  });

  test('sends an update every 60 seconds until stopped, whether or not the last one worked', () => {
    const app = loadApp();
    app.armAndSend().reply(500);
    app.wait(59);
    assert.equal(app.alerts().length, 1);
    app.wait(1);
    assert.equal(app.alerts().length, 2);
    app.alerts()[1].reply(200, ACCEPTED);
    app.wait(60);
    assert.equal(app.alerts().length, 3);
    assert.deepEqual(app.alerts().map((q) => q.body.type), ['KITE_EMERGENCY', 'KITE_EMERGENCY_UPDATE', 'KITE_EMERGENCY_UPDATE']);
  });

  test('uses at most one timer, so an alert works during a session', () => {
    const app = loadApp();
    app.armAndSend();
    for (let i = 0; i < 130; i++) {
      app.wait(1);
      assert.ok(app.env.timers.filter((t) => t.running).length <= 1);
    }
  });

  for (const [name, accuracy] of [['no position', 0], ['last known only', 1]]) {
    test(`cannot arm without a valid GPS fix: ${name}`, () => {
      const app = loadApp({ accuracy });
      assert.ok(hasRed(app.screen(), "No GPS fix - can't send"), 'says why before arming');
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 0);
      const screen = app.screen();
      assert.ok(hasRed(screen, FAILURE_HEADLINE));
      assert.ok(has(screen, 'No GPS fix'), 'says why after trying');
      assert.equal(app.alerts().length, 0);
      app.set({ accuracy: 3 });
      assert.ok(!has(app.screen(), FAILURE_HEADLINE), 'clears once there is a fix');
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 1);
    });
  }

  test('a weak but current fix can still arm', () => {
    const app = loadApp({ accuracy: 2 });
    assert.ok(app.texts().includes('GPS ready'));
    assert.ok(app.texts().includes('40.302 N') && app.texts().includes('111.881 W'));
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 1);
  });

  test('cannot arm with no connection, but an LTE watch can arm without a phone', () => {
    const app = loadApp({ phone: false });
    app.screen();
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 0);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.ok(has(app.screen(), 'No phone connection'));

    const lte = loadApp({ phone: false, connection: true });
    lte.screen();
    lte.delegate.onSelect();
    assert.equal(lte.view.getState(), 1);
  });

  test('phone lost after arming is shown as not sent, then retried', () => {
    const app = loadApp();
    app.screen();
    app.delegate.onSelect();
    app.set({ phone: false, connection: false });
    app.delegate.onSelect();
    app.alerts().at(-1).reply(-104);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    app.wait(60);
    app.alerts().at(-1).reply(200, ACCEPTED);
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
  });

  test('an update that gets no reply within 30 seconds replaces LOCATION SENT', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.wait(60);
    assert.equal(app.alerts().length, 2);
    app.wait(29);
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
    app.wait(1);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
  });

  test('SELECT sends nothing extra while an alert is running', () => {
    const app = loadApp();
    const request = app.armAndSend();
    app.delegate.onSelect();
    request.reply(500);
    app.delegate.onSelect();
    app.wait(60);
    app.alerts().at(-1).reply(200, ACCEPTED);
    app.delegate.onSelect();
    assert.equal(app.alerts().length, 2);
  });

  test('a failed update after an accepted alert is shown as not sent', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.wait(60);
    app.alerts().at(-1).reply(-300);
    const screen = app.screen();
    assert.ok(hasRed(screen, FAILURE_HEADLINE));
    assert.ok(!has(screen, SUCCESS_HEADLINE));
    assert.ok(has(screen, 'Accepted 1 of 2'));
  });

  test('when GPS is lost, updates send the last good position and say it is old', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.set({ accuracy: 1 });
    app.wait(60);
    const [first, second] = app.alerts().map((q) => q.body);
    assert.deepEqual([first.lat, first.lon, first.fix], [40.302, -111.881, true]);
    assert.deepEqual([second.lat, second.lon, second.fix], [40.302, -111.881, false]);
    assert.ok(app.texts().includes('No GPS - last position'));
    app.alerts().at(-1).reply(500);
    assert.ok(app.texts().includes('No GPS - last position'));
  });

  test('says how many seconds ago the position was read from a valid fix', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.wait(20);
    app.screen();
    app.set({ accuracy: 1 });
    app.wait(40);
    app.set({ accuracy: 0 });
    app.wait(60);
    app.set({ accuracy: 3 });
    app.wait(60);
    const ages = app.alerts().map((q) => [q.body.fix, q.body.fix_age]);
    assert.deepEqual(ages, [[true, 0], [false, 40], [false, 100], [true, 0]]);
  });

  test('without any fix, the age is sent as unknown and not as the time since the watch started', () => {
    const app = loadApp({ accuracy: 0 });
    app.view.sendNow();
    assert.deepEqual([app.alerts()[0].body.fix, app.alerts()[0].body.fix_age], [false, -1]);
  });

  test('a late reply to a cancelled alert does not mark a new alert as sent', () => {
    const app = loadApp();
    const old = app.armAndSend();
    app.delegate.onBack();
    app.wait(30);
    app.alerts().at(-1).reply(200, CANCELLED);
    app.delegate.onBack();
    app.armAndSend();
    old.reply(200, ACCEPTED);
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
  });

  test('a late reply to an older attempt does not hide that the newest one timed out', () => {
    const app = loadApp();
    const first = app.armAndSend();
    app.wait(60);
    first.reply(200, ACCEPTED);
    app.wait(30);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
  });

  test("the alert goes to the live address with this watch's token", () => {
    const request = loadApp().armAndSend();
    assert.equal(request.url, 'https://liftforecast.com/api/emergency-location');
    assert.equal(request.auth, 'Bearer wt_test');
    assert.deepEqual(Object.keys(request.body).sort(), ['fix', 'fix_age', 'lat', 'lon', 'msg', 'ts', 'type']);
    assert.deepEqual([request.body.fix, request.body.fix_age, request.body.ts], [true, 0, 123456]);
  });

  /** Every line on the screen, top to bottom, with "!" before red ones. */
  const lines = (app) => app.screen().map((d) => `${d.color === 'COLOR_RED' ? '!' : ''}${d.text}`);
  const NOT_PLB = 'Not a PLB replacement';
  const HERE_NOW = '40.30200, -111.88100';

  test('each alert screen shows exactly these lines', () => {
    const app = loadApp();
    assert.deepEqual(lines(app), ['SEND LOCATION', 'HOLD SELECT', 'to arm location alert', '40.302 N', '111.881 W', 'GPS ready', NOT_PLB]);
    app.delegate.onSelect();
    assert.deepEqual(lines(app), ['ARMED', '3', 'SELECT = SEND NOW', 'BACK = CANCEL', '40.3020, -111.8810']);
    app.delegate.onSelect();
    assert.deepEqual(lines(app), ['!SENDING...', 'TRANSMITTING', HERE_NOW, 'Attempt 1', 'BACK = stop sending']);
    app.alerts()[0].reply(200, ACCEPTED);
    assert.deepEqual(lines(app), ['LOCATION SENT', HERE_NOW, 'Texted 2 of 2 contacts', 'Delivery not confirmed', 'In danger? Call 911',
      'New text every 5 min', 'BACK = stop']);
    app.delegate.onBack();
    assert.deepEqual(lines(app), ['ALERT STOPPED', 'Telling contacts...', 'SELECT = send again']);
    app.wait(30);
    assert.deepEqual(lines(app), ['ALERT STOPPED', '!CONTACTS NOT TOLD', 'No reply in time', "Call them if you're safe", 'SELECT = try again', 'BACK = close']);
    app.delegate.onSelect();
    assert.deepEqual(lines(app), ['ALERT STOPPED', 'Telling contacts...', 'SELECT = send again']);
    app.alerts().at(-1).reply(200, CANCELLED);
    assert.deepEqual(lines(app), ['ALERT STOPPED', 'Told 2 of 2 contacts', 'BACK = close']);
  });

  test('each setup screen shows exactly these lines', () => {
    const position = ['40.302 N', '111.881 W', 'GPS ready', NOT_PLB];
    const app = loadApp({ token: null });
    assert.deepEqual(lines(app), ['SEND LOCATION', '!Watch not paired', 'SELECT = get pairing code', ...position]);
    app.delegate.onSelect();
    const bottom = ["!Can't send alerts yet", '!In danger? Call 911', 'BACK = close'];
    assert.deepEqual(lines(app), ['PAIR WATCH', 'Getting a code...', ...bottom]);
    app.link().reply(200, { token: 'wt_new', code: 'ABCD2345', expires_in: 600 });
    assert.deepEqual(lines(app), ['PAIR WATCH', 'ABCD-2345', 'Enter within 10 min at', 'liftforecast.com > Watch', ...bottom]);

    const alone = loadApp({ link: { ...PAIRED, reason: 'no_contacts' } });
    assert.deepEqual(lines(alone), ['SEND LOCATION', '!No emergency contacts', 'See liftforecast.com', ...position]);
    alone.delegate.onSelect();
    assert.deepEqual(lines(alone), ['SEND LOCATION', `!${FAILURE_HEADLINE}`, 'No emergency contacts', "Alert can't be armed", NOT_PLB]);
  });

  test('red warnings use the largest font that fits inside a round screen', () => {
    const failed = loadApp();
    failed.armAndSend().reply(500);
    const refused = loadApp({ accuracy: 0 });
    refused.screen();
    refused.delegate.onSelect();
    const alone = loadApp({ link: { ...PAIRED, reason: 'no_contacts' } });
    const untold = loadApp();
    untold.armAndSend().reply(200, ACCEPTED);
    untold.delegate.onBack();
    untold.alerts().at(-1).reply(502);

    const unpaired = loadApp({ token: null });
    for (const [app, text] of [[unpaired, 'Watch not paired'], [failed, FAILURE_HEADLINE], [refused, FAILURE_HEADLINE], [alone, 'No emergency contacts'], [untold, 'CONTACTS NOT TOLD']]) {
      const { y, font } = app.screen().find((d) => d.text === text && d.color === 'COLOR_RED');
      const roundWidth = 2 * Math.sqrt(130 ** 2 - (130 - y) ** 2);
      assert.ok(textWidth(text, font) <= roundWidth, `${text} in ${font} at ${y}`);
      const fonts = Object.keys(FONT_WIDTHS);
      const larger = fonts[fonts.indexOf(font) - 1];
      assert.ok(!larger || textWidth(text, larger) > 260 * 0.78, `${text} could use ${larger}`);
    }
  });

  test('a second alert starts from the beginning', () => {
    const app = loadApp();
    app.screen();
    app.delegate.onSelect();
    app.wait(2);
    app.delegate.onSelect();
    app.alerts()[0].reply(200, ACCEPTED);
    app.wait(50);
    app.delegate.onBack();
    app.alerts().at(-1).reply(200, CANCELLED);
    app.delegate.onBack();

    app.screen();
    app.delegate.onSelect();
    assert.ok(app.texts().includes('3'));
    app.delegate.onSelect();
    assert.ok(app.texts().includes('Attempt 1'));
    app.delegate.onBack();
    assert.equal(app.alerts().length, 3, 'waits for this alert, not the last one');
    app.alerts().at(-1).reply(500);
    app.alerts().at(-1).reply(200, CANCELLED);
    app.delegate.onBack();
    app.armAndSend().reply(500);
    assert.ok(app.texts().includes('Accepted 0 of 1'));
  });

  test('an earlier refusal is not shown again after the problem is fixed', () => {
    const app = loadApp({ accuracy: 0 });
    app.screen();
    app.delegate.onSelect();
    assert.ok(has(app.screen(), FAILURE_HEADLINE));
    app.set({ accuracy: 4 });
    assert.ok(has(app.screen(), 'HOLD SELECT'));
    app.set({ accuracy: 0 });
    assert.ok(!has(app.screen(), FAILURE_HEADLINE));
  });

  test('arming reads GPS at that moment, not at the last redraw', () => {
    const app = loadApp();
    app.screen();
    app.env.accuracy = 0;
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 0);
  });

  test('checks the account again when the screen opens or an alert is closed, but not during one', () => {
    const app = loadApp();
    const checks = () => app.env.all.filter((q) => q.body.action === 'status').length;
    app.armAndSend().reply(200, ACCEPTED);
    app.view.onShow();
    assert.equal(checks(), 1);
    app.delegate.onBack();
    app.alerts().at(-1).reply(200, CANCELLED);
    app.delegate.onBack();
    assert.equal(checks(), 2);
    app.link().reply(200, PAIRED);
    app.view.onShow();
    assert.equal(checks(), 3);
  });

  // ── Stopping an alert ────────────────────────────────────────

  test('BACK stops the alert, tells contacts and says how many were told', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.delegate.onBack();
    assert.deepEqual(app.alerts().at(-1).body, { type: 'KITE_EMERGENCY_CANCEL' });
    assert.ok(app.texts().includes('Telling contacts...'));
    app.alerts().at(-1).reply(200, { ...CANCELLED, contacts_told: 2 });
    assert.ok(app.texts().includes('Told 2 of 2 contacts'));
    app.wait(120);
    assert.equal(app.alerts().length, 2, 'no more updates');
    app.delegate.onBack();
    assert.equal(app.view.getState(), 0);
    assert.ok(app.env.timers.every((t) => !t.running));
    assert.equal(app.env.pushed.length, 0);
  });

  test('stopping waits for an alert still on its way, so "stopped" always arrives last', () => {
    for (const settle of [(app, q) => q.reply(200, ACCEPTED), (app) => app.wait(30)]) {
      const app = loadApp();
      const alert = app.armAndSend();
      app.delegate.onBack();
      app.delegate.onBack();
      assert.equal(app.alerts().length, 1);
      settle(app, alert);
      assert.equal(app.alerts().at(-1).body.type, 'KITE_EMERGENCY_CANCEL');
      assert.ok(!has(app.screen(), SUCCESS_HEADLINE));
    }
  });

  for (const [name, fail] of [
    ['refused', (app) => app.alerts().at(-1).reply(502, { status: 'not_sent' })],
    ['200 with another status', (app) => app.alerts().at(-1).reply(200, { status: 'queued' })],
    ['no reply', (app) => app.wait(30)],
  ]) {
    test(`says contacts were not told, and SELECT tries again: ${name}`, () => {
      const app = loadApp();
      app.armAndSend().reply(200, ACCEPTED);
      app.delegate.onBack();
      fail(app);
      assert.ok(hasRed(app.screen(), 'CONTACTS NOT TOLD'));
      app.delegate.onSelect();
      assert.equal(app.alerts().length, 3);
      app.alerts().at(-1).reply(200, CANCELLED);
      assert.ok(app.texts().includes('Told 2 of 2 contacts'));
      app.delegate.onSelect();
      assert.equal(app.alerts().length, 3, 'nothing left to try');
    });
  }

  test('a late reply to a stop that timed out still counts', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.delegate.onBack();
    app.wait(30);
    app.alerts().at(-1).reply(200, { ...CANCELLED, contacts_told: 1, contacts_total: 1 });
    assert.ok(app.texts().includes('Told 1 of 1 contacts'));
  });

  test('SELECT right after a mistaken BACK keeps the alert that is on its way', () => {
    const app = loadApp();
    const alert = app.armAndSend();
    app.wait(5);
    app.delegate.onBack();
    app.screen();
    app.delegate.onSelect();
    assert.ok(app.texts().includes('SENDING...'));
    assert.equal(app.alerts().length, 1, 'no stop and no second alert');
    alert.reply(200, ACCEPTED);
    assert.ok(has(app.screen(), SUCCESS_HEADLINE));
    app.wait(60);
    assert.equal(app.alerts().at(-1).body.type, 'KITE_EMERGENCY_UPDATE', 'and updates go on');

    app.delegate.onBack();
    app.delegate.onSelect();
    assert.ok(has(app.screen(), SUCCESS_HEADLINE), 'an accepted alert goes back to its own screen');
    app.wait(30);
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE), 'and its update can still time out');
  });

  test('SELECT sends a new alert at once while the stop has no answer', () => {
    const app = loadApp();
    app.armAndSend().reply(200, ACCEPTED);
    app.delegate.onBack();
    const stop = app.alerts().at(-1);
    app.screen();
    app.delegate.onSelect();
    assert.deepEqual(app.alerts().map((q) => q.body.type), ['KITE_EMERGENCY', 'KITE_EMERGENCY_CANCEL', 'KITE_EMERGENCY']);
    assert.ok(app.texts().includes('Attempt 1'));
    stop.reply(200, CANCELLED);
    assert.ok(app.texts().includes('SENDING...'), 'the late answer to the stop changes nothing');
    app.alerts().at(-1).reply(502);
    assert.ok(app.texts().includes('Accepted 0 of 1'));

    app.wait(9);
    assert.equal(app.alerts().length, 3);
    app.wait(1);
    assert.equal(app.alerts().at(-1).body.type, 'KITE_EMERGENCY_UPDATE', 'repeats soon, in case the stop arrived last');
    app.wait(59);
    assert.equal(app.alerts().length, 4);
    app.wait(1);
    assert.equal(app.alerts().length, 5);
    assert.ok(app.env.timers.filter((t) => t.running).length <= 1);
  });

  test('a late answer after closing the stop screen changes nothing', () => {
    for (const late of [[200, CANCELLED], [502, { status: 'not_sent' }]]) {
      const app = loadApp();
      app.armAndSend().reply(200, ACCEPTED);
      app.delegate.onBack();
      app.wait(30);
      const stop = app.alerts().at(-1);
      app.delegate.onBack();
      app.link().reply(200, PAIRED);
      const before = lines(app);
      stop.reply(...late);
      app.set({});
      assert.deepEqual(lines(app), before);
      assert.equal(app.view.getState(), 0);
      assert.equal(app.alerts().length, 2);
    }
  });

  test('BACK never closes the app or ends the session during an alert', () => {
    const steps = {
      armed: (app) => { app.screen(); app.delegate.onSelect(); },
      sending: (app) => app.armAndSend(),
      sent: (app) => app.armAndSend().reply(200, ACCEPTED),
      'not sent': (app) => app.armAndSend().reply(500),
      'waiting to stop': (app) => { app.armAndSend(); app.delegate.onBack(); },
      stopping: (app) => { app.armAndSend().reply(200, ACCEPTED); app.delegate.onBack(); },
      'not told': (app) => { app.armAndSend().reply(200, ACCEPTED); app.delegate.onBack(); app.alerts().at(-1).reply(502); },
      told: (app) => { app.armAndSend().reply(200, ACCEPTED); app.delegate.onBack(); app.alerts().at(-1).reply(200, CANCELLED); },
    };
    for (const [name, arrive] of Object.entries(steps)) {
      for (const recording of [true, false]) {
        const app = loadApp();
        app.env.recording = recording;
        arrive(app);
        assert.equal(app.delegate.onBack(), true, name);
        assert.deepEqual(app.env.pushed, [], name);
      }
    }
  });

  test('the screen redraws as soon as an answer arrives', () => {
    const shows = (app, before, answer, after) => {
      assert.ok(has(app.screen(), before), before);
      answer();
      assert.ok(has(app.screen(), after), after);
    };
    const app = loadApp();
    app.armAndSend();
    shows(app, 'SENDING...', () => app.alerts().at(-1).reply(200, ACCEPTED), SUCCESS_HEADLINE);
    app.delegate.onBack();
    shows(app, 'Telling contacts...', () => app.alerts().at(-1).reply(200, CANCELLED), 'Told 2 of 2 contacts');
    const refused = loadApp();
    refused.armAndSend();
    shows(refused, 'SENDING...', () => refused.alerts().at(-1).reply(500), FAILURE_HEADLINE);
    const checked = loadApp({ link: null });
    shows(checked, 'HOLD SELECT', () => checked.link().reply(200, { ...PAIRED, reason: 'no_contacts' }), 'No emergency contacts');
    const unpaired = pairing();
    shows(unpaired, 'Getting a code...', () => unpaired.link().reply(200, START), 'ABCD-2345');
  });

  test('contact counts sent as text are ignored and do not crash the app', () => {
    const app = loadApp();
    app.armAndSend().reply(200, { ...ACCEPTED, contacts_total: '2' });
    assert.ok(app.texts().includes('Texted 2 of 2 contacts'));
    app.delegate.onBack();
    app.alerts().at(-1).reply(200, { ...CANCELLED, contacts_told: '2' });
    assert.ok(app.texts().includes('Told 0 of 2 contacts'));
  });

  test('stopping an alert that never went out says nobody had been texted', () => {
    const app = loadApp();
    app.armAndSend().reply(502);
    app.delegate.onBack();
    app.alerts().at(-1).reply(200, { status: 'cancelled', contacts_told: 0, contacts_total: 0 });
    assert.ok(app.texts().includes('Nobody had been texted'));
  });

  test('BACK with no alert ends the session or closes the app', () => {
    const app = loadApp();
    app.delegate.onBack();
    assert.equal(app.env.pushed.length, 1);
    assert.notEqual(app.env.pushed[0], 'exit');
    app.env.recording = false;
    app.delegate.onBack();
    assert.equal(app.env.pushed.at(-1), 'exit');
  });

  // ── Pairing ──────────────────────────────────────────────────

  const START = { token: 'wt_new', code: 'ABCD2345', expires_in: 600 };
  function pairing(options) {
    const app = loadApp({ token: null, ...options });
    app.screen();
    app.delegate.onSelect();
    return app;
  }

  test('an unpaired watch says so, shows a code, and can send once the code is entered', () => {
    const app = loadApp({ token: null });
    assert.ok(hasRed(app.screen(), 'Watch not paired'));
    assert.ok(!has(app.screen(), 'HOLD SELECT'));
    app.delegate.onSelect();
    assert.deepEqual(app.link().body, { action: 'start', device: 'device-id' });
    assert.equal(app.link().auth, undefined);
    assert.ok(app.texts().includes('Getting a code...'));
    app.link().reply(200, START);
    assert.ok(app.texts().includes('ABCD-2345'));
    assert.ok(hasRed(app.screen(), 'In danger? Call 911'));

    app.wait(5);
    assert.deepEqual([app.link().body.action, app.link().auth, app.link().type], ['status', 'Bearer wt_new', 'REQUEST_CONTENT_TYPE_JSON']);
    app.link().reply(200, { state: 'waiting' });
    assert.ok(app.texts().includes('ABCD-2345'));
    app.wait(5);
    app.link().reply(200, PAIRED);
    app.wait(1);
    assert.equal(app.view.getState(), 0);
    assert.ok(app.texts().includes('HOLD SELECT'));
    assert.deepEqual(app.env.storage, { alert_token: 'wt_new' });
    assert.equal(app.armAndSend().auth, 'Bearer wt_new');
    assert.equal(app.alerts().length, 1);
  });

  test('an unpaired watch never sends an alert', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.delegate.onSelect();
    app.wait(20);
    assert.equal(app.alerts().length, 0);
  });

  test('without a connection, an unpaired watch shows NOT SENT instead of a code', () => {
    const app = pairing({ phone: false });
    assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
    assert.equal(app.env.all.length, 0);
  });

  test('a code that was entered after the screen closed still pairs the watch', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.delegate.onBack();
    assert.equal(app.view.getState(), 0);
    const reopened = loadApp({ token: null, storage: app.env.storage });
    assert.equal(reopened.env.storage.alert_token, 'wt_new');
    assert.ok(reopened.texts().includes('HOLD SELECT'));
  });

  test('says why there is no code', () => {
    for (const [fail, message] of [
      [(app) => app.link().reply(503), "Couldn't get code (503)"],
      [(app) => app.link().reply(-104), 'No phone connection'],
      [(app) => app.link().reply(200, {}), "Couldn't get code (200)"],
      [(app) => app.link().reply(200, { ...START, code: 12345678 }), "Couldn't get code (200)"],
      [(app) => app.link().reply(200, { ...START, expires_in: '600' }), "Couldn't get code (200)"],
      [(app) => app.link().reply(500, START), "Couldn't get code (500)"],
      [(app) => app.wait(30), 'No reply in time'],
      [(app) => { app.link().reply(200, START); app.wait(599); assert.equal(app.view.getState(), 5); app.wait(1); }, 'Code expired'],
    ]) {
      const app = pairing();
      fail(app);
      app.wait(1);
      assert.equal(app.view.getState(), 0);
      assert.ok(app.texts().includes(message), message);
      assert.ok(app.env.timers.every((t) => !t.running));
    }
  });

  test('a slow check does not pile up requests or lose its answer', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.wait(25);
    assert.equal(app.env.all.filter((q) => q.body.action === 'status').length, 1);
    app.link().reply(200, PAIRED);
    app.wait(1);
    assert.ok(app.texts().includes('HOLD SELECT'));
  });

  for (const [reason, message] of [['no_contacts', 'No emergency contacts'], ['texting_not_set_up', 'Texting not set up']]) {
    test(`says so before arming and refuses to arm: ${reason}`, () => {
      const app = loadApp({ link: { ...PAIRED, reason } });
      assert.ok(hasRed(app.screen(), message));
      assert.ok(!has(app.screen(), 'HOLD SELECT'));
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 0);
      assert.ok(hasRed(app.screen(), FAILURE_HEADLINE));
      assert.ok(has(app.screen(), message));

      app.link().reply(200, PAIRED);
      app.screen();
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 1, 'SELECT checked again, so a new contact counts at once');
    });
  }

  test('a check that fails or never answers does not block an alert', () => {
    for (const code of [null, -104, 500, 503]) {
      const app = loadApp({ link: null });
      if (code) app.link().reply(code);
      app.screen();
      app.delegate.onSelect();
      assert.equal(app.view.getState(), 1, String(code));
      assert.equal(app.env.storage.alert_token, 'wt_test');
    }
  });

  test('a check that never gets an answer does not stop later checks', () => {
    const app = loadApp({ link: { ...PAIRED, reason: 'no_contacts' } });
    const checks = () => app.env.all.filter((q) => q.body.action === 'status').length;
    app.screen();
    app.delegate.onSelect();
    assert.equal(checks(), 2);
    const lost = app.link();
    app.wait(29);
    app.delegate.onSelect();
    assert.equal(checks(), 2, 'gives it 30 seconds');
    app.wait(1);
    app.delegate.onSelect();
    assert.equal(checks(), 3);
    app.link().reply(200, PAIRED);
    lost.reply(200, { ...PAIRED, reason: 'no_contacts' });
    app.screen();
    app.delegate.onSelect();
    assert.equal(app.view.getState(), 1, 'the older answer does not override the newer one');
  });

  test('a lost check does not stop a code from pairing', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.wait(5);
    app.wait(30);
    assert.equal(app.env.all.filter((q) => q.body.action === 'status').length, 2);
    app.link().reply(200, PAIRED);
    app.wait(1);
    assert.equal(app.env.storage.alert_token, 'wt_new');
  });

  test('a code that takes a few seconds to arrive still works', () => {
    const app = pairing();
    app.wait(8);
    assert.ok(app.texts().includes('Getting a code...'));
    assert.equal(app.env.all.length, 1, 'nothing to ask about yet');
    app.link().reply(200, START);
    assert.ok(app.texts().includes('ABCD-2345'));
    app.wait(5);
    app.link().reply(200, PAIRED);
    app.wait(1);
    assert.ok(app.texts().includes('HOLD SELECT'));
  });

  test('closing the pairing screen drops a code still on its way', () => {
    const app = pairing();
    const old = app.link();
    app.delegate.onBack();
    old.reply(200, START);
    assert.equal(app.env.storage.alert_token_pending, undefined);
    app.delegate.onSelect();
    assert.ok(app.texts().includes('Getting a code...'));
    app.link().reply(200, { ...START, code: 'WXYZ6789' });
    assert.ok(app.texts().includes('WXYZ-6789'));
  });

  test('a new code replaces an old one, whose late check changes nothing', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.wait(5);
    const oldCheck = app.link();
    app.delegate.onBack();
    app.delegate.onSelect();
    app.link().reply(200, { ...START, token: 'wt_newer', code: 'WXYZ6789' });
    oldCheck.reply(200, { state: 'unknown' });
    assert.ok(app.texts().includes('WXYZ-6789'));
    app.wait(5);
    assert.equal(app.link().auth, 'Bearer wt_newer');
    app.link().reply(200, PAIRED);
    assert.equal(app.env.storage.alert_token, 'wt_newer');
  });

  test('asks about the code every 5 seconds, also after a failed check', () => {
    const app = pairing();
    app.link().reply(200, START);
    const checks = () => app.env.all.filter((q) => q.body.action === 'status').length;
    app.wait(4);
    assert.equal(checks(), 0);
    app.wait(1);
    assert.equal(checks(), 1);
    app.link().reply(503, { state: 'unknown' });
    app.wait(4);
    assert.equal(checks(), 1);
    assert.ok(app.texts().includes('ABCD-2345'), 'a failed check does not drop the code');
    app.wait(1);
    assert.equal(checks(), 2);
  });

  test('a code the server no longer knows is shown as expired, and forgotten', () => {
    const app = pairing();
    app.link().reply(200, START);
    app.wait(5);
    app.link().reply(200, { state: 'unknown' });
    app.wait(1);
    assert.equal(app.view.getState(), 0);
    assert.ok(app.texts().includes('Code expired'));
    assert.deepEqual(app.env.storage, {});

    app.delegate.onSelect();
    app.link().reply(200, START);
    app.wait(5);
    assert.ok(app.texts().includes('ABCD-2345'));
    assert.equal(app.link().body.action, 'status', 'the old error does not stop the new code from working');
  });

  test('a forgotten unused code is not an error when the screen opens', () => {
    const app = loadApp({ token: null, storage: { alert_token_pending: 'wt_old' }, link: { state: 'unknown' } });
    assert.ok(!app.texts().includes('Code expired'));
    assert.deepEqual(app.env.storage, {});
  });

  test('a watch with no ID says so', () => {
    const app = loadApp({ token: null });
    app.screen();
    app.env.device = null;
    app.delegate.onSelect();
    app.wait(1);
    assert.ok(app.texts().includes('This watch has no ID'));
    assert.equal(app.env.all.length, 0);
  });

  test('a watch unlinked on the website goes back to not paired', () => {
    const app = loadApp({ link: { state: 'unknown' } });
    assert.ok(hasRed(app.screen(), 'Watch not paired'));
    assert.equal(app.env.storage.alert_token, undefined);
    app.delegate.onSelect();
    assert.equal(app.link().auth, undefined, 'and can be paired again');
  });
}
