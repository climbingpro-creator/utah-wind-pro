// @vitest-environment jsdom
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SMSAlertSettings from './SMSAlertSettings';

vi.mock('../lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'token' } } }) } },
}));
vi.mock('../context/ThemeContext', () => ({ useTheme: () => ({ theme: 'light' }) }));
vi.mock('../services/PushService', () => ({
  getPushStatus: async () => 'unsubscribed', subscribeToPush: vi.fn(), unsubscribeFromPush: vi.fn(),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PHONE = '+18015550100';
const fresh = {
  phone: null, verified: false, codePending: false, pendingPhone: null,
  paused: false, quietStart: '22:00', quietEnd: '07:00', textingAvailable: true,
};
const confirmed = { ...fresh, phone: PHONE, verified: true };

let root;
let container;
let calls;
let replies; // action or path -> [status, body]

beforeEach(() => {
  localStorage.clear();
  calls = [];
  replies = { status: [200, fresh], save: [200, {}] };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    const name = String(url).endsWith('/api/sms-verify') ? body.action : 'save';
    calls.push([name, body]);
    const [status, reply] = replies[name];
    return new Response(JSON.stringify(reply), { status });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
const open = async () => {
  await act(async () => root.render(<SMSAlertSettings isOpen onClose={() => {}} />));
  await settle();
};
const text = () => container.textContent.replace(/\s+/g, ' ');
const button = (name) => [...container.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.textContent).includes(name));
const click = async (el) => { await act(async () => el.click()); await settle(); };
const type = (selector, value) => act(async () => {
  const input = container.querySelector(selector);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const enterPhone = () => type('input[type=tel]', '8015550100');
const tickConsent = async () => {
  const box = container.querySelector('input[type=checkbox]');
  if (box) await click(box);
};
const sent = (name) => calls.filter(([n]) => n === name).map(([, body]) => body);
const useLocal = (prefs) => localStorage.setItem('utahwind_sms_prefs', JSON.stringify(prefs));

describe('sign-up form', () => {
  it('needs an unticked consent box with every disclosure and working links', async () => {
    await open();
    const box = container.querySelector('input[type=checkbox]');
    expect(box.checked).toBe(false);
    const wording = container.querySelector(`label[for=${box.id}]`).textContent;
    for (const phrase of ['LiftForecast (Arcadia INC)', 'recurring automated session wind alert texts', 'Message frequency varies', 'Message and data rates may apply', 'HELP for help', 'STOP to opt out', 'not a condition of purchase']) {
      expect(wording).toContain(phrase);
    }
    const links = Object.fromEntries([...container.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')]));
    expect(links).toEqual({ 'Terms of Service': 'https://liftforecast.com/terms.html', 'Privacy Policy': 'https://liftforecast.com/privacy.html' });

    await enterPhone();
    await click(button('Verify & Enable Alerts'));
    expect(sent('send-code')).toEqual([]);
    replies['send-code'] = [200, { sent: true }];
    await click(box);
    await click(button('Verify & Enable Alerts'));
    expect(sent('send-code')).toEqual([{ action: 'send-code', phone: expect.stringContaining('801'), consent: '2026-12-27' }]);
  });

  it('promises only the alerts that are texted', async () => {
    await open();
    expect(text()).not.toMatch(/glass|severe/i);
  });

  it('says a code was sent only when it was', async () => {
    replies['send-code'] = [200, { sent: true }];
    await open();
    await enterPhone();
    await tickConsent();
    await click(button('Verify & Enable Alerts'));
    expect(text()).toContain('We sent a 6-digit code to (801) 555-0100');
  });

  it.each([
    ['codes cannot be checked', [503, { reason: 'tries-unavailable', error: "We can't check codes right now. Try again in a few minutes." }], "We can't check codes right now. Try again in a few minutes."],
    ['the server failed', [500, { error: 'db down' }], "couldn't reach the server"],
  ])('explains a code that was not accepted when %s', async (_name, reply, message) => {
    replies.status = [200, { ...fresh, codePending: true, pendingPhone: PHONE }];
    replies.verify = reply;
    await open();
    await type('input[inputmode=numeric]', '123456');
    await click(button('Confirm Code'));
    expect(text()).toContain(message);
    expect(text()).not.toContain('db down');
  });

  it.each([
    ['texting is not set up', [200, { sent: false, reason: 'twilio-not-configured' }], "aren't turned on yet"],
    ['the text was refused', [200, { sent: false, reason: 'sms-failed' }], "couldn't send a code"],
    ['the number replied STOP', [200, { sent: false, reason: 'opted-out' }], 'Text START'],
    ['the server failed', [500, { error: 'db down' }], "couldn't reach the server"],
  ])('explains it when %s', async (_name, reply, message) => {
    replies['send-code'] = reply;
    await open();
    await enterPhone();
    await tickConsent();
    await click(button('Verify & Enable Alerts'));
    expect(text()).toContain(message);
    expect(text()).not.toMatch(/We sent|A2P|under review|once approved/);
  });

  describe('when codes are limited', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 27, 9, 30, 20) }));
    afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

    it.each([
      ['later today', 'too-many-codes', new Date(2026, 11, 27, 9, 40, 5), 'Please wait before asking for another code. You can try again today at 9:41 AM.'],
      ['on another day', 'too-many-codes', new Date(2026, 11, 28, 8, 5, 0), 'You can try again Monday at 8:05 AM.'],
      ['after midnight, once rounded up', 'too-many-codes', new Date(2026, 11, 27, 23, 59, 30), 'You can try again Monday at 12:00 AM.'],
      ['when the daily cap is reached', 'daily-cap', new Date(2026, 11, 27, 18, 0, 0), "We can't send any more codes for now. You can try again today at 6:00 PM."],
    ])('says when to try again: %s', async (_name, reason, at, message) => {
      replies['send-code'] = [429, { sent: false, reason, retryAt: at.toISOString() }];
      await open();
      await enterPhone();
      await tickConsent();
      await click(button('Verify & Enable Alerts'));
      expect(text()).toContain(message);
      expect(text()).not.toContain('We sent');
    });

    it("gives the time in the reader's own time zone", async () => {
      vi.stubEnv('TZ', 'America/Denver');
      vi.setSystemTime(new Date('2026-12-28T02:30:00Z'));
      replies['send-code'] = [429, { sent: false, reason: 'too-many-codes', retryAt: '2026-12-28T03:10:00Z' }];
      await open();
      await enterPhone();
      await tickConsent();
      await click(button('Verify & Enable Alerts'));
      expect(text()).toContain('You can try again today at 8:10 PM.');
    });

    it('says when a new code can be sent, and keeps the code box open', async () => {
      replies.status = [200, { ...fresh, codePending: true, pendingPhone: PHONE }];
      replies['send-code'] = [429, { sent: false, reason: 'too-many-codes', retryAt: new Date(2026, 11, 27, 9, 31, 0).toISOString() }];
      await open();
      await click(button('Resend code'));
      expect(text()).toContain('You can try again today at 9:31 AM.');
      expect(button('Confirm Code')).toBeTruthy();
    });

    it('says to try again in a few minutes when the limit cannot be checked', async () => {
      replies['send-code'] = [503, { sent: false, reason: 'limit-unavailable', error: 'x' }];
      await open();
      await enterPhone();
      await tickConsent();
      await click(button('Verify & Enable Alerts'));
      expect(text()).toContain("We can't send codes right now, so we didn't save your number. Try again in a few minutes.");
    });
  });

  it('still leads to push settings without a number', async () => {
    replies.status = [200, { ...fresh, textingAvailable: false }];
    await open();
    await click(button('Other alert settings'));
    expect(text()).toContain('Push Notifications');
    expect(text()).toContain('No confirmed number, so no texts');
  });
});

describe('settings', () => {
  it('reads the server on opening and saves nothing', async () => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [200, { ...confirmed, paused: true, quietStart: '20:00' }];
    await open();
    expect(sent('save')).toEqual([]);
    expect(text()).toContain('Session Alerts Paused');
    expect(container.querySelector('select').value).toBe('20');
  });

  it.each([
    ['texting is off', false, "Text messages aren't turned on yet"],
    ['texting is on', true, "We won't text (801) 555-0100 until you confirm it"],
  ])('is honest about an unconfirmed number when %s', async (_name, textingAvailable, message) => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [200, { ...fresh, phone: PHONE, textingAvailable }];
    await open();
    expect(text()).toContain(message);
    expect(text()).not.toMatch(/A2P|once approved|Alerts Active/);
  });

  it('does not claim alerts are on when the server cannot be reached', async () => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [500, { error: 'db down' }];
    await open();
    expect(text()).toContain('Status Unavailable');
    expect(text()).not.toMatch(/Alerts (Active|On)/);
  });

  it('saves settings without touching the number or the pause', async () => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [200, confirmed];
    await open();
    calls.length = 0;
    await click(button('Save Preferences'));
    const [body] = sent('save');
    expect(body).not.toHaveProperty('phone');
    expect(body.alerts).not.toHaveProperty('paused');
    expect(text()).toContain('Saved to your account');
  });

  it('does not say "Saved" when the save failed', async () => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [200, confirmed];
    await open();
    replies.save = [500, {}];
    await click(button('Save Preferences'));
    expect(text()).not.toContain('Saved!');
    expect(text()).toMatch(/Couldn't save/);
  });
});

describe('pausing and removing', () => {
  beforeEach(async () => {
    useLocal({ phone: '(801) 555-0100', enabled: true });
    replies.status = [200, confirmed];
    await open();
    calls.length = 0;
  });
  const toggle = () => container.querySelector('button[aria-label="Session alerts"]') || container.querySelector('button.rounded-full');

  it('pauses on the server at once', async () => {
    await click(toggle());
    expect(sent('save')).toEqual([{ alerts: { paused: true } }]);
    expect(text()).toContain('Session Alerts Paused');
  });

  it('says so when pausing fails', async () => {
    replies.save = [500, {}];
    await click(toggle());
    expect(text()).toContain("Couldn't pause");
    expect(text()).toContain('Session Alerts On');
  });

  it('removes the number on the server', async () => {
    replies.remove = [200, { removed: true }];
    await click(button('Remove number') || button('Change phone number or remove'));
    expect(sent('remove')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('utahwind_sms_prefs')).phone).toBe('');
  });

  it('keeps showing the number when removal fails', async () => {
    replies.remove = [500, { error: 'db down' }];
    await click(button('Remove number') || button('Change phone number or remove'));
    expect(text()).toContain("Couldn't remove your number");
    expect(text()).toContain('(801) 555-0100');
  });
});

describe.each(['wind', 'water'])('legal pages in the %s app', (app) => {
  const page = (name) => readFileSync(resolve(`../${app}/public/${name}.html`), 'utf8').replace(/\s+/g, ' ');

  it('privacy policy has the wording Twilio requires', () => {
    const privacy = page('privacy');
    expect(privacy).toContain('All the above categories exclude text messaging originator opt-in data and consent; this information won’t be shared with any third parties.');
    for (const phrase of ['Arcadia INC', '<strong>STOP</strong>', '<strong>HELP</strong>', 'Message and data rates may apply.']) {
      expect(privacy).toContain(phrase);
    }
  });

  it('terms describe the texts that are sent and how to opt in and out', () => {
    const terms = page('terms');
    for (const phrase of ['LiftForecast, operated by Arcadia INC', 'session wind alerts', 'ticking the consent box', 'Message frequency varies', 'Message and data rates may apply', '<strong>STOP</strong>', '<strong>START</strong>', '<strong>HELP</strong>', 'Carriers are not liable']) {
      expect(terms).toContain(phrase);
    }
    expect(terms).not.toContain('fishing conditions, and session notifications');
  });
});
