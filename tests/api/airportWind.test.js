import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import observations from './fixtures/nws-observations-2026-12-27.json';

const mocks = vi.hoisted(() => ({ axios: vi.fn(), saved: [] }));
vi.mock('axios', () => ({ default: mocks.axios }));

vi.mock('../../api/lib/supabase.js', () => {
  const table = (name) => ({
    select: () => table(name),
    eq: () => table(name),
    insert(row) { mocks.saved.push({ table: name, row }); return table(name); },
    single: async () => (name === 'subscriptions'
      ? { data: { tier: 'pro', status: 'active' } }
      : { data: mocks.saved.at(-1).row, error: null }),
  });
  return {
    getSupabase: () => ({ from: table }),
    verifyAuth: async () => ({ user: { id: 'user-1' } }),
  };
});

const { weatherService } = await import('../../packages/weather/src/services/WeatherService.js');
const { default: catchLog } = await import('../../api/catch-log.js');

const { KPVU, KSLC } = observations;
const withWind = (speed, gust = speed) => ({
  properties: { ...KSLC.properties, windSpeed: speed, windGust: gust },
});

async function appReading(observation) {
  mocks.axios.mockResolvedValue({ data: observation });
  const [station] = await weatherService.fetchNwsAirportData([{ id: 'KPVU', name: 'Provo Municipal' }]);
  return station;
}

async function savedCatch(observation) {
  vi.stubGlobal('fetch', async (url) => (String(url).startsWith('https://api.weather.gov/')
    ? new Response(JSON.stringify({ features: [observation] }))
    : new Response('', { status: 503 })));
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await catchLog({ method: 'POST', body: { locationId: 'utah-lake', caughtAt: '2026-12-27T16:00:00Z' } }, res);
  expect(res.code).toBe(201);
  return mocks.saved.at(-1).row;
}

beforeEach(() => { mocks.saved.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('airport wind from the National Weather Service', () => {
  it('shows a real 5.544 km/h as 3.4 mph in the apps', async () => {
    const station = await appReading(KPVU);
    expect(station.windSpeed).toBeCloseTo(3.44, 2);
    expect(station.windGust).toBeNull();
    expect(station.windDirection).toBe(20);
  });

  it('converts gusts the same way', async () => {
    const station = await appReading(KSLC);
    expect(station.windSpeed).toBeCloseTo(14.99, 2);
    expect(station.windGust).toBeCloseTo(23.04, 2);
  });

  it('saves a real 5.544 km/h as 3 mph in the catch log', async () => {
    expect(await savedCatch(KPVU)).toMatchObject({ wind_speed: 3, wind_gust: null, wind_direction: 20 });
  });

  it('saves gusts the same way', async () => {
    expect(await savedCatch(KSLC)).toMatchObject({ wind_speed: 15, wind_gust: 23 });
  });

  it.each([
    ['wmoUnit:km_h-1', 16.09344],
    ['unit:km_h-1', 16.09344],
    ['wmoUnit:m_s-1', 4.4704],
    ['wmoUnit:kt', 8.68976],
  ])('reads 10 mph sent as %s', async (unitCode, value) => {
    const observation = withWind({ unitCode, value });
    const station = await appReading(observation);
    expect(station.windSpeed).toBeCloseTo(10, 3);
    expect(station.windGust).toBeCloseTo(10, 3);
    expect(await savedCatch(observation)).toMatchObject({ wind_speed: 10, wind_gust: 10 });
  });

  it.each([
    ['an unknown unit', { unitCode: 'wmoUnit:furlong_h-1', value: 16 }],
    ['no unit', { value: 16 }],
    ['no value', { unitCode: 'wmoUnit:km_h-1', value: null }],
  ])('treats %s as missing and keeps the rest of the reading', async (_, wind) => {
    const station = await appReading(withWind(wind));
    expect(station).toMatchObject({ windSpeed: null, windGust: null, windDirection: KSLC.properties.windDirection.value });
    expect(station.temperature).not.toBeNull();
    const row = await savedCatch(withWind(wind));
    expect(row).toMatchObject({ wind_speed: null, wind_gust: null });
    expect(row.air_temp).not.toBeNull();
  });

  it('keeps a measured calm as 0, not missing', async () => {
    const calm = withWind({ unitCode: 'wmoUnit:km_h-1', value: 0 }, { unitCode: 'wmoUnit:km_h-1', value: null });
    expect((await appReading(calm)).windSpeed).toBe(0);
    expect(await savedCatch(calm)).toMatchObject({ wind_speed: 0, wind_gust: null });
  });
});
