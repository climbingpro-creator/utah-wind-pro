// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import axios, { AxiosError } from 'axios';
import { getActiveAlerts, getForecastSummary } from '@utahwind/weather';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SevereWeatherAlerts from './SevereWeatherAlerts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TEN_MINUTES = 10 * 60 * 1000;
const warning = {
  properties: {
    id: 'w1', event: 'High Wind Warning', severity: 'Severe',
    headline: 'High Wind Warning until 6 PM', description: 'West winds 40 mph with gusts to 65 mph',
    onset: '2026-12-26T18:00:00Z', ends: '2026-12-27T01:00:00Z', areaDesc: 'Utah Lake',
  },
};

const answer = (data) => () => Promise.resolve({ status: 200, data });
const fail = (message, code, status) => () => Promise.reject(new AxiosError(message, code, {}, {}, status && { status }));

const failures = [
  ['offline', fail('Network Error', 'ERR_NETWORK')],
  ['timed out', fail('timeout of 10000ms exceeded', 'ECONNABORTED')],
  ['HTTP 429', fail('Request failed with status code 429', 'ERR_BAD_REQUEST', 429)],
  ['HTTP 503', fail('Request failed with status code 503', 'ERR_BAD_RESPONSE', 503)],
  ['a web page instead of alert data', answer('<html>maintenance</html>')],
  ['an empty body', answer('')],
  ['JSON with no alert list', answer({ title: 'Unexpected problem' })],
  ['an alert with no details', answer({ features: [{}] })],
];

let root;
let host;
let respond;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-26T19:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(axios, 'get').mockImplementation(() => respond());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function open(first) {
  respond = first;
  await act(async () => { root.render(<SevereWeatherAlerts />); });
  return host.textContent;
}

async function refresh(next) {
  respond = next;
  await act(async () => { await vi.advanceTimersByTimeAsync(TEN_MINUTES); });
  return host.textContent;
}

describe('weather alert panel', () => {
  it.each(failures)('says alerts are unavailable, not clear: %s', async (_name, failure) => {
    const text = await open(failure);
    expect(text).toContain('Weather Alerts Unavailable');
    expect(text).not.toContain('No Active Alerts');
    expect(text).not.toContain('conditions are normal');
  });

  it('says there are no active alerts when NWS answers with none', async () => {
    const text = await open(answer({ features: [] }));
    expect(text).toContain('No Active Alerts');
    expect(text).not.toMatch(/unavailable/i);
  });

  it('keeps a warning on screen when a refresh fails, and says how old it is', async () => {
    const before = await open(answer({ features: [warning] }));
    expect(before).toContain('High Wind Warning');
    const updated = before.match(/Updated ([\d:]+ [AP]M)/)[1];

    const after = await refresh(fail('Network Error', 'ERR_NETWORK'));
    expect(after).toContain('High Wind Warning');
    expect(after).toContain(`Alert updates unavailable. These are from ${updated}`);
    expect(after).not.toContain('No Active Alerts');
  });

  it('adds the date to the note once the warning is from an earlier day', async () => {
    const fetched = new Date(2026, 11, 26, 23, 55);
    vi.setSystemTime(fetched);
    await open(answer({ features: [warning] }));

    const after = await refresh(fail('Network Error', 'ERR_NETWORK'));
    expect(new Date().getDate()).toBe(27);
    expect(after).toContain('High Wind Warning');
    expect(after).toMatch(/These are from Sat, Dec 26,? (at )?11:55\sPM and may be out of date/);
  });

  // In Utah the UTC date changes at 5 or 6 PM, so a UTC comparison gets both wrong.
  it.each([
    ['5:05 PM the same day', '2026-12-26T23:55:00Z', /These are from 4:55:00\sPM and/],
    ['12:05 AM the next day', '2026-12-27T06:55:00Z', /These are from Sat, Dec 26,? (at )?11:55\sPM and/],
  ])('decides whether to add the date by local time: %s', async (_case, fetched, note) => {
    vi.stubEnv('TZ', 'America/Denver');
    vi.setSystemTime(new Date(fetched));
    await open(answer({ features: [warning] }));
    expect(await refresh(fail('Network Error', 'ERR_NETWORK'))).toMatch(note);
  });

  it('stops saying clear when a refresh fails, and recovers on the next answer', async () => {
    await open(answer({ features: [] }));
    const failed = await refresh(fail('Network Error', 'ERR_NETWORK'));
    expect(failed).toContain('Weather Alerts Unavailable');
    expect(failed).not.toContain('No Active Alerts');

    const recovered = await refresh(answer({ features: [warning] }));
    expect(recovered).toContain('High Wind Warning');
    expect(recovered).not.toMatch(/unavailable/i);
  });
});

describe('alert data for other callers', () => {
  it.each(failures)('getActiveAlerts rejects: %s', async (_name, failure) => {
    respond = failure;
    await expect(getActiveAlerts()).rejects.toThrow('Weather alerts unavailable');
  });

  it('getForecastSummary reports alerts as unknown, not absent', async () => {
    respond = fail('Network Error', 'ERR_NETWORK');
    expect(await getForecastSummary()).toMatchObject({ alertsUnavailable: true, hasActiveAlert: null });
  });
});
