import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import morning from './fixtures/udot-2026-12-27.json';

const mocks = vi.hoisted(() => {
  Object.assign(process.env, {
    VAPID_PUBLIC_KEY: 'test', VAPID_PRIVATE_KEY: 'test',
    INTERNAL_API_KEY: 'internal', CRON_SECRET: 'cron',
    UPSTASH_REDIS_REST_URL: 'http://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test',
  });
  for (const key of ['UDOT_API_KEY', 'SYNOPTIC_TOKEN', 'QSTASH_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY', 'RESEND_API_KEY', 'RESEND_KEY']) {
    delete process.env[key];
  }
  return { pushes: [], tables: {} };
});

vi.mock('web-push', () => ({
  default: {
    setVapidDetails() {},
    async sendNotification(_sub, payload) { mocks.pushes.push(JSON.parse(payload)); },
  },
}));

vi.mock('../../api/lib/supabase.js', () => {
  const query = (table) => new Proxy({}, {
    get: (_, key) => key === 'then'
      ? (resolve) => resolve({ data: mocks.tables[table] ?? [], error: null })
      : () => query(table),
  });
  return { getSupabase: () => ({ from: query, auth: { admin: { listUsers: async () => ({ data: { users: [] } }) } } }) };
});

const { default: dispatchAlerts } = await import('../../api/internal/3-dispatch-alerts.js');
const { default: pushCheck } = await import('../../api/cron/push-check.js');
const { default: ingest } = await import('../../api/cron/1-ingest.js');
const { default: fishingAlerts } = await import('../../api/internal/5-fishing-alerts.js');
const { fetchUdotLatest } = await import('../../api/lib/udotAdapter.js');
const { getLakeConfig } = await import('../../api/lib/stations.js');
const { default: nwsPositions } = await import('./fixtures/nws-station-positions-2026-12-27.json');

const NOW = new Date('2026-12-26T19:00:00Z');
const OWN = 'KPVU'; // configured station for utah-lake
const OTHER = 'KSLC';
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();

const reading = (over = {}) => ({
  stationId: OWN, windSpeed: 1, windGust: null, windDirection: 180,
  temperature: 45, observedAt: minutesAgo(10), source: 'nws', ...over,
});
const forecast = (speed) => ({
  fetchedAt: minutesAgo(5),
  grids: { 'utah-lake': { hourly: Array.from({ length: 24 }, (_, h) => ({ localHour: h, speed, dirDeg: 180, temp: 45, text: 'Sunny' })), sevenDay: [] } },
});

let redis;
let liveStations;
let udotFeed;
let otherSources;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.pushes.length = 0;
  redis = {};
  liveStations = {};
  udotFeed = null;
  otherSources = () => null;
  vi.stubGlobal('fetch', async (url, init = {}) => {
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (String(url).startsWith('http://redis.test')) {
      const [command, key, value] = JSON.parse(init.body);
      if (command === 'SET') redis[key] = value;
      if (command === 'LPUSH') redis[key] = [value, ...(redis[key] ?? [])];
      return json({ result: command === 'LRANGE' ? redis[key] ?? [] : redis[key] ?? null });
    }
    if (udotFeed && String(url).includes('udottraffic.utah.gov')) return json(udotFeed);
    const station = String(url).match(/stations\/(\w+)\/observations\/latest/)?.[1];
    if (station && liveStations[station]) {
      const { windSpeed, windGust, observedAt } = liveStations[station];
      const kmh = (mph) => ({ value: mph == null ? null : mph / 0.621371 });
      return json({ properties: { timestamp: observedAt, windSpeed: kmh(windSpeed), windGust: kmh(windGust), windDirection: { value: 180 }, temperature: { value: 7 } } });
    }
    const other = otherSources(String(url));
    if (other) return json(other);
    throw new Error('offline');
  });
});

afterEach(() => {
  delete process.env.UDOT_API_KEY;
  delete process.env.SYNOPTIC_TOKEN;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function calmPushes(handler, { lake = 'utah-lake', snapshot, live, nws, alerts } = {}) {
  if (snapshot) {
    redis['obs:index'] = ['obs:latest'];
    redis['obs:latest'] = JSON.stringify({ timestamp: minutesAgo(1), stations: snapshot, observations: { [lake]: snapshot } });
  }
  if (nws) redis['nws:forecasts'] = JSON.stringify(nws);
  liveStations = live ?? {};
  mocks.tables = {
    push_subscriptions: [{ user_id: 'u1', endpoint: 'https://push.test/u1', p256dh: 'k', auth_key: 'k' }],
    user_preferences: [{ user_id: 'u1', default_lake: lake, alerts: { glassNotify: true, fishingAlerts: { enabled: true }, ...alerts } }],
    subscriptions: [{ user_id: 'u1', tier: 'pro', status: 'active' }],
    favorite_locations: [{ user_id: 'u1', location_id: lake, notify: true }],
  };
  const res = { setHeader() {}, end() { return res; }, status(code) { res.code = code; return res; }, json(body) { res.body = body; return res; } };
  const method = handler === pushCheck ? 'GET' : 'POST';
  await handler({ method, headers: { 'x-internal-key': 'internal', authorization: 'Bearer cron' }, body: {} }, res);
  expect(res.code).toBe(200);
  return mocks.pushes.filter((p) => /glass|flat water/i.test(`${p.title} ${p.body}`));
}

const notCurrent = [
  ['null wind speed', [reading({ windSpeed: null })]],
  ['reading 61 minutes old', [reading({ observedAt: minutesAgo(61) })]],
  ['reading with no time', [reading({ observedAt: null })]],
  ['reading dated in the future', [reading({ observedAt: minutesAgo(-120) })]],
  ['negative wind speed', [reading({ windSpeed: -1 })]],
  ['negative gust', [reading({ windGust: -9999 })]],
  ['value estimated from a neighboring station', [reading({ source: 'translated', _originalSource: 'wu-pws' })]],
  ['weather-model value stored under the station ID', [reading({ source: 'open-meteo' })]],
  ["lake's own station missing, another one calm", [reading({ stationId: OTHER })]],
];
const calmNow = [
  ['1 mph with no gust reported', [reading()]],
  ['1 mph with a 3 mph gust', [reading({ windGust: 3 })]],
  ['exactly 0 mph', [reading({ windSpeed: 0 })]],
  ['reading 60 minutes old', [reading({ observedAt: minutesAgo(60) })]],
];
const notCalm = [
  ['12 mph', [reading({ windSpeed: 12, windGust: 18 })]],
  ['2 mph gusting 9', [reading({ windSpeed: 2, windGust: 9 })]],
];

describe.each([
  ['stage 3 alerts', dispatchAlerts],
  ['fishing alerts', fishingAlerts],
])('%s from the stored snapshot', (_name, handler) => {
  it.each(notCurrent)('sends no calm-water push: %s', async (_case, snapshot) => {
    expect(await calmPushes(handler, { snapshot })).toEqual([]);
  });
  it.each(calmNow)('still sends the calm-water push: %s', async (_case, snapshot) => {
    expect(await calmPushes(handler, { snapshot })).toHaveLength(1);
  });
  it.each(notCalm)('sends no calm-water push: %s', async (_case, snapshot) => {
    expect(await calmPushes(handler, { snapshot })).toEqual([]);
  });
});

describe.each([
  ['stage 3 alerts', dispatchAlerts],
  ['push-check', pushCheck],
  ['fishing alerts', fishingAlerts],
])('%s from a live fetch', (_name, handler) => {
  it.each([
    ['null wind speed', { [OWN]: reading({ windSpeed: null }) }],
    ['negative wind speed', { [OWN]: reading({ windSpeed: -1 }) }],
    ['negative gust', { [OWN]: reading({ windGust: -9999 }) }],
    ['reading with no time', { [OWN]: reading({ observedAt: undefined }) }],
    ['stale reading', { [OWN]: reading({ observedAt: minutesAgo(61) }) }],
    ['only another station answers', { [OTHER]: reading() }],
    ['every source down', {}],
  ])('sends no calm-water push: %s', async (_case, live) => {
    expect(await calmPushes(handler, { live })).toEqual([]);
  });
  it('still sends the calm-water push for a current calm reading', async () => {
    const pushes = await calmPushes(handler, { live: { [OWN]: reading() } });
    expect(pushes).toHaveLength(1);
    expect(pushes[0].body).toContain('1 mph');
  });
});

describe("lakes whose own station is too far away, or can't be placed", () => {
  // Over 15 miles, measured from the positions NWS and UDOT publish.
  const tooFar = [
    'fish-lake', 'otter-creek', 'piute', 'minersville', 'panguitch', 'starvation', 'green-a', 'green-b', 'green-c',
    'rush-lake', 'grantsville', 'stockton-bar', 'echo', 'rockport', 'east-canyon', 'scofield',
    'weber-upper', 'weber-middle', 'weber-lower',
  ];
  const unknown = ['utah-lake-zigzag', 'utah-lake-mm19', 'flaming-gorge'];
  const nearest = ['quail-creek', 'hyrum', 'west-mountain', 'provo-lower', 'jordanelle', 'lake-powell', 'steinaker', 'utah-lake-sandy'];
  const handlers = [['stage 3 alerts', dispatchAlerts], ['push-check', pushCheck], ['fishing alerts', fishingAlerts]];
  const own = (lake, over) => reading({ stationId: getLakeConfig(lake).primary, ...over });
  // Only airports can be served live here; UDOT, Tempest and Synoptic stations need a key.
  const live = (lake, over) => ({ [getLakeConfig(lake).primary]: own(lake, over) });
  const airport = (lake) => /^K/.test(getLakeConfig(lake).primary) && nwsPositions.stations[getLakeConfig(lake).primary];

  describe.each(handlers.filter(([, handler]) => handler !== pushCheck))('%s from the stored snapshot', (_name, handler) => {
    it.each([...tooFar, ...unknown])('sends no calm-water push for %s', async (lake) => {
      expect(await calmPushes(handler, { lake, snapshot: [own(lake)] })).toEqual([]);
    });
    it.each(nearest)('still sends one for %s', async (lake) => {
      expect(await calmPushes(handler, { lake, snapshot: [own(lake)] })).toHaveLength(1);
    });
  });

  it('sends one for Yuba, 13 miles from its station by its saved point', async () => {
    expect(await calmPushes(dispatchAlerts, { lake: 'yuba', snapshot: [own('yuba', { source: 'udot' })] })).toHaveLength(1);
  });

  // Neither NWS nor UDOT lists Deer Creek's station. Tyler Lyon confirmed that it is at the lake.
  describe.each([['stage 3 alerts', dispatchAlerts], ['fishing alerts', fishingAlerts]])('%s for Deer Creek', (_name, handler) => {
    const pushes = (snapshot) => calmPushes(handler, { lake: 'deer-creek', snapshot });
    const tempest = (over) => reading({ stationId: 'TEMPEST_DC', source: 'tempest', ...over });

    it('sends one from a fresh reading of its own station', async () => {
      expect(await pushes([tempest()])).toHaveLength(1);
    });
    it.each([
      ['its reading is 61 minutes old', [tempest({ observedAt: minutesAgo(61) })]],
      ['its reading is a model value', [tempest({ source: 'open-meteo' })]],
      ['it is windy', [tempest({ windSpeed: 12, windGust: 18 })]],
      ['only other stations are calm', ['KHCR', 'TEMPEST_111255', 'KUTHEBER26'].map((stationId) => reading({ stationId }))],
    ])('sends none when %s', async (_case, snapshot) => {
      expect(await pushes(snapshot)).toEqual([]);
    });
  });

  describe.each(handlers)('%s from a live fetch', (_name, handler) => {
    it.each([...tooFar, ...unknown].filter(airport))('sends no calm-water push for %s', async (lake) => {
      expect(await calmPushes(handler, { lake, live: live(lake) })).toEqual([]);
    });
    it.each(nearest)('still sends one for %s', async (lake) => {
      expect(await calmPushes(handler, { lake, live: live(lake) })).toHaveLength(1);
    });
  });

  describe.each([['stage 3 alerts', 'snapshot', dispatchAlerts], ['stage 3 alerts', 'live', dispatchAlerts], ['push-check', 'live', pushCheck]])('%s, %s', (_name, from, handler) => {
    it.each([...tooFar, ...unknown].filter((lake) => from === 'snapshot' || airport(lake)))('still sends windy and severe alerts for %s', async (lake) => {
      const wind = { windSpeed: 45, windGust: 45 };
      const setUp = from === 'snapshot' ? { snapshot: [own(lake, wind)] } : { live: live(lake, wind) };
      const alerts = { glassNotify: true, windThreshold: 10, severeNotify: true };
      await calmPushes(handler, { lake, alerts, ...setUp });
      expect(mocks.pushes.map((p) => p.tag)).toEqual(['wind-threshold', 'severe-weather']);
    });
  });
});

describe('fishing alerts without a measured reading', () => {
  it('does not treat a calm forecast as flat water right now', async () => {
    expect(await calmPushes(fishingAlerts, { nws: forecast(3) })).toEqual([]);
  });
  it('sends nothing for a water with no station', async () => {
    expect(await calmPushes(fishingAlerts, { lake: 'gunlock', nws: forecast(3) })).toEqual([]);
  });
  it("uses the lake's own windy station, not a calm one listed first", async () => {
    const snapshot = [reading({ stationId: OTHER }), reading({ windSpeed: 18, windGust: 24 })];
    expect(await calmPushes(fishingAlerts, { snapshot })).toEqual([]);
  });
});

describe('UDOT wind values', () => {
  it.each([
    [0, 0],
    ['0', 0],
    [3.5, 3.5],
    [null, null],
    ['', null],
    ['N/A', null],
  ])('reads %j as %j', async (raw, expected) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify([
      { StationName: 'US-40 @ MP 41 Co-Op Creek', LastUpdated: NOW.getTime() / 1000, WindSpeedAvg: raw, WindSpeedGust: raw },
    ])));
    const [station] = await fetchUdotLatest(['UTCOP'], `key-${JSON.stringify(raw)}`);
    expect(station.OBSERVATIONS.wind_speed_value_1.value).toBe(expected);
    expect(station.OBSERVATIONS.wind_gust_value_1.value).toBe(expected);
  });
});

describe('calm-water pushes from the UDOT readings saved on 2026-12-27', () => {
  const CO_OP = 'US-40 @ MP 41 Co-Op Creek';
  const change = (name, over) => morning.stations.map((s) => (s.StationName === name ? { ...s, ...over } : s));
  let feedNumber = 0;

  beforeEach(() => vi.setSystemTime(new Date('2026-12-27T16:05:00Z')));

  async function pushesFor(handler, lake, feed = morning.stations) {
    udotFeed = feed;
    process.env.UDOT_API_KEY = `feed-${feedNumber++}`; // the feed is cached by key
    if (handler !== fishingAlerts) return calmPushes(handler, { lake });
    // Fishing alerts read UDOT stations from the stored snapshot, not live.
    const [own] = await fetchUdotLatest([getLakeConfig(lake).primary], process.env.UDOT_API_KEY);
    const wind = own?.OBSERVATIONS;
    const snapshot = own ? [reading({
      stationId: own.STID, source: own._source, observedAt: wind.date_time,
      windSpeed: wind.wind_speed_value_1.value, windGust: wind.wind_gust_value_1.value,
    })] : [];
    return calmPushes(handler, { lake, snapshot });
  }

  describe.each([
    ['stage 3 alerts', dispatchAlerts],
    ['push-check', pushCheck],
    ['fishing alerts', fishingAlerts],
  ])('%s', (_name, handler) => {
    it.each([
      'strawberry', 'strawberry-ladders', 'strawberry-bay', 'strawberry-view', 'strawberry-river',
    ])('sends none for %s, where Co-Op Creek gusted 7.5 mph', async (lake) => {
      expect(await pushesFor(handler, lake)).toEqual([]);
    });
    it('sends none for Powder Mountain or Bear Lake, which were not calm', async () => {
      expect(await pushesFor(handler, 'powder-mountain')).toEqual([]);
      expect(await pushesFor(handler, 'bear-lake')).toEqual([]);
    });
    it('sends one for Pineview, which was calm', async () => {
      const pushes = await pushesFor(handler, 'pineview');
      expect(pushes).toHaveLength(1);
      expect(pushes[0].body).toContain('2 mph');
    });
    it('sends one for Bear Lake once its own station is calm', async () => {
      const feed = change('US-89 @ MP 498 Garden City', { WindSpeedAvg: '1.00', WindSpeedGust: '2.00' });
      expect(await pushesFor(handler, 'bear-lake', feed)).toHaveLength(1);
    });
    it('sends one for Strawberry once Co-Op Creek is calm', async () => {
      expect(await pushesFor(handler, 'strawberry', change(CO_OP, { WindSpeedAvg: '1.00', WindSpeedGust: '2.00' }))).toHaveLength(1);
    });
    it('sends none when UDOT renames the station', async () => {
      const renamed = change(CO_OP, { StationName: 'US-40 @ Co-Op Creek', WindSpeedAvg: '0.00', WindSpeedGust: '0.00' });
      expect(await pushesFor(handler, 'strawberry', renamed)).toEqual([]);
    });
  });

  it("does not repeat Monte Cristo's six-day-old wind as a windy alert", async () => {
    udotFeed = morning.stations;
    process.env.UDOT_API_KEY = `feed-${feedNumber++}`;
    mocks.tables = {
      push_subscriptions: [{ user_id: 'u1', endpoint: 'https://push.test/u1', p256dh: 'k', auth_key: 'k' }],
      user_preferences: [{ user_id: 'u1', default_lake: 'monte-cristo', alerts: { windThreshold: 10 } }],
    };
    const res = { setHeader() {}, end() { return res; }, status() { return res; }, json() { return res; } };
    await dispatchAlerts({ method: 'POST', headers: { 'x-internal-key': 'internal' }, body: {} }, res);
    expect(mocks.pushes).toEqual([]);
  });
});

describe('readings that arrive with no time', () => {
  const observed = (time) => (time ? { date_time: time } : {});
  let feedNumber = 0;
  const sources = {
    NWS: ['utah-lake', (mph, time) => {
      liveStations = { [OWN]: { windSpeed: mph, windGust: mph, observedAt: time } };
    }],
    UDOT: ['strawberry', (mph, time) => {
      process.env.UDOT_API_KEY = `untimed-${feedNumber++}`; // the feed is cached by key
      udotFeed = [{
        StationName: 'US-40 @ MP 41 Co-Op Creek', WindSpeedAvg: String(mph), WindSpeedGust: String(mph),
        LastUpdated: time ? new Date(time).getTime() / 1000 : null,
      }];
    }],
    Synoptic: ['utah-lake-vineyard', (mph, time) => {
      process.env.SYNOPTIC_TOKEN = 'test';
      const wind = { value: mph, ...observed(time) };
      otherSources = (url) => url.includes('synopticdata.com')
        && { STATION: [{ STID: 'AMFKM', OBSERVATIONS: { wind_speed_value_1: wind, wind_gust_value_1: wind } }] };
    }],
    Tempest: ['deer-creek', (mph, time) => {
      otherSources = (url) => url.includes('/station/114523')
        && { obs: [{ wind_avg: mph / 2.237, wind_gust: mph / 2.237, timestamp: time ? new Date(time).getTime() / 1000 : null }] };
    }],
  };

  async function pushesAfterIngest(source, mph, time) {
    const [lake, set] = sources[source];
    set(mph, time);
    const res = { setHeader() {}, status(code) { res.code = code; return res; }, json() { return res; } };
    await ingest({ method: 'GET', headers: { authorization: 'Bearer cron' } }, res);
    expect(res.code).toBe(200);

    mocks.tables = {
      push_subscriptions: [{ user_id: 'u1', endpoint: 'https://push.test/u1', p256dh: 'k', auth_key: 'k' }],
      user_preferences: [{ user_id: 'u1', default_lake: lake, alerts: { glassNotify: true, windThreshold: 10, severeNotify: true } }],
    };
    await dispatchAlerts({ method: 'POST', headers: { 'x-internal-key': 'internal' }, body: {} }, res);
    return mocks.pushes.map((p) => p.tag);
  }

  it('stores a Weather Underground reading with an unknown time, not the current time', async () => {
    vi.stubEnv('WU_API_KEY', 'test');
    otherSources = (url) => url.includes('api.weather.com')
      && { observations: [{ stationID: url.match(/stationId=(\w+)/)[1], imperial: { windSpeed: 1, windGust: 1 } }] };
    const res = { setHeader() {}, status() { return res; }, json() { return res; } };
    await ingest({ method: 'GET', headers: { authorization: 'Bearer cron' } }, res);
    vi.unstubAllEnvs();

    const stored = Object.entries(redis).filter(([key]) => key.startsWith('obs:') && key !== 'obs:index')
      .flatMap(([, value]) => JSON.parse(value).stations ?? []).filter((s) => s.source === 'wu-pws');
    expect(stored.length).toBeGreaterThan(0);
    expect(new Set(stored.map((s) => s.observedAt))).toEqual(new Set([null]));
  });

  describe.each(Object.keys(sources))('%s', (source) => {
    it('are not proof of calm', async () => {
      expect(await pushesAfterIngest(source, 1, undefined)).toEqual([]);
    });
    it('still send windy and severe alerts', async () => {
      expect(await pushesAfterIngest(source, 45, undefined)).toEqual(['wind-threshold', 'severe-weather']);
    });
    it('are proof of calm once they have a time', async () => {
      expect(await pushesAfterIngest(source, 1, minutesAgo(10))).toEqual(['glass-conditions']);
    });
  });
});
