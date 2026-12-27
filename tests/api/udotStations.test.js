import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from './fixtures/udot-2026-12-27.json';
import { LAKE_STATIONS } from '../../api/lib/stations.js';
import { LAKE_CONFIGS } from '../../packages/weather/src/config/lakeStations.js';
import { fetchUdotLatest, UDOT_STATION_IDS } from '../../api/lib/udotAdapter.js';

const NOW = new Date('2026-12-27T16:05:00Z');
const seconds = (minutesAgo) => NOW.getTime() / 1000 - minutesAgo * 60;
const current = fixture.stations.map((s) => ({ ...s, LastUpdated: seconds(10) }));
const without = (name) => current.filter((s) => s.StationName !== name);

let feedNumber = 0;
async function latest(ids, feed = current) {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(feed)));
  return fetchUdotLatest(ids, `feed-${feedNumber++}`); // the feed is cached by key
}

function miles([lat1, lon1], [lat2, lon2]) {
  const rad = Math.PI / 180;
  const h = Math.sin((lat2 - lat1) * rad / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return 7918 * Math.asin(Math.sqrt(h));
}
const position = (station) => [Number(station.LATITUDE), Number(station.LONGITUDE)];

let warn;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OWN_STATION = {
  'strawberry': 'US-40 @ MP 41 Co-Op Creek',
  'strawberry-ladders': 'US-40 @ MP 41 Co-Op Creek',
  'strawberry-bay': 'US-40 @ MP 41 Co-Op Creek',
  'strawberry-view': 'US-40 @ MP 41 Co-Op Creek',
  'strawberry-river': 'US-40 @ MP 41 Co-Op Creek',
  'powder-mountain': 'SR-158 @ MP 11.5 Powder Mountain',
  'monte-cristo': 'SR-39 @ MP 46 Monte Cristo',
  'pineview': 'SR-39 @ MP 14 Pineview Dam',
  'bear-lake': 'US-89 @ MP 498 Garden City',
  'yuba': 'I-15 @ MP 215 Lampson Canyon',
  'potm-north': 'I-15 @ Alpine Pt of Mtn',
};

describe('each location that relies on a UDOT station', () => {
  it('is listed here', () => {
    const configured = Object.keys(LAKE_STATIONS).filter((id) => UDOT_STATION_IDS.has(LAKE_STATIONS[id].primary));
    expect(configured.sort()).toEqual(Object.keys(OWN_STATION).sort());
  });
  it.each(Object.entries(OWN_STATION))('%s gets %s', async (location, name) => {
    const stations = await latest([LAKE_STATIONS[location].primary]);
    expect(stations.map((s) => s.NAME)).toEqual([name]);
  });
});

// The position check below can't settle these: another Deer Creek station is half
// a mile away, and NWS doesn't list the other two.
describe('stations a position can\'t tell apart', () => {
  it.each([
    ['UTDCD', 'US-189 @ Deer Creek Dam'],
    ['UTCHL', 'US-189 @ Charleston'],
    ['UT7', 'I-15 @ Bluffdale'],
  ])('%s is %s', async (id, name) => {
    expect((await latest([id])).map((s) => s.NAME)).toEqual([name]);
  });
});

describe('station names', () => {
  it('finds every configured station', async () => {
    const stations = await latest([...UDOT_STATION_IDS]);
    expect(stations.map((s) => s.STID).sort()).toEqual([...UDOT_STATION_IDS].sort());
    expect(warn).not.toHaveBeenCalled();
  });
  it('gives no reading and logs it when a station is missing, even with a similar one nearby', async () => {
    expect(await latest(['UTCOP'], without('US-40 @ MP 41 Co-Op Creek'))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('UTCOP'));
  });
  it.each([
    'US-40 @ MP 41 Co-Op Creek North',
    'New US-40 @ MP 41 Co-Op Creek',
    'US-40 @ MP 42 Co-Op Creek',
    'Co-Op Creek',
    '',
    null,
  ])('does not accept %j for Co-Op Creek', async (StationName) => {
    const feed = current.map((s) => (s.StationName === 'US-40 @ MP 41 Co-Op Creek' ? { ...s, StationName } : s));
    expect(await latest(['UTCOP'], feed)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('gives no reading when two stations share the name', async () => {
    const twin = { ...current.find((s) => s.StationName === 'I-15 @ Orem'), Latitude: 37 };
    expect(await latest(['UTORM'], [...current, twin])).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('ignores only letter case and stray spaces', async () => {
    const feed = [{ ...current[0], StationName: ' us-40 @  MP 41 co-op creek ' }];
    expect(await latest(['UTCOP'], feed)).toHaveLength(1);
  });
  it('still returns the other stations when one is missing', async () => {
    const stations = await latest(['UTCOP', 'UTHEB'], without('US-40 @ MP 41 Co-Op Creek'));
    expect(stations.map((s) => s.STID)).toEqual(['UTHEB']);
  });
});

describe('reading age', () => {
  const orem = (LastUpdated) => latest(['UTORM'], [{ ...current.find((s) => s.StationName === 'I-15 @ Orem'), LastUpdated }]);
  it.each([
    ['61 minutes old', seconds(61)],
    ['six days old', seconds(6 * 24 * 60)],
    ['dated tomorrow', seconds(-24 * 60)],
  ])('gives no reading and logs it: %s', async (_case, time) => {
    expect(await orem(time)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('UTORM'));
  });
  it('keeps a reading 60 minutes old', async () => {
    expect(await orem(seconds(60))).toHaveLength(1);
  });
  it.each([null, undefined, 0, '', 'yesterday'])('does not invent a time when UDOT sends %j', async (time) => {
    const [station] = await orem(time);
    const times = Object.values(station.OBSERVATIONS).map((o) => (o && typeof o === 'object' ? o.date_time : o));
    expect(new Set(times)).toEqual(new Set([null]));
  });
});

// Guards the configuration: a name that points at the wrong town fails here.
describe('station positions', () => {
  // The farthest real ones today are 13 miles (Yuba) and 43 miles (Echo).
  const MAX_OWN_MILES = 15;
  const MAX_SUPPORTING_MILES = 45;
  const NOT_LISTED_BY_NWS = ['UTCHL', 'UT7'];

  it('puts each station where the National Weather Service puts that ID', async () => {
    const stations = await latest([...UDOT_STATION_IDS]);
    const wrong = stations
      .filter((s) => !NOT_LISTED_BY_NWS.includes(s.STID))
      .filter((s) => !(miles(position(s), fixture.nwsPositions[s.STID] ?? []) < 0.5))
      .map((s) => `${s.STID} ${s.NAME}`);
    expect(wrong).toEqual([]);
  });

  it('keeps each station a sensible distance from every location that uses it', async () => {
    const stations = new Map((await latest([...UDOT_STATION_IDS])).map((s) => [s.STID, s]));
    const tooFar = [];
    let checked = 0;
    for (const [location, { synoptic, primary }] of Object.entries(LAKE_STATIONS)) {
      for (const id of new Set([...synoptic, primary])) {
        if (!UDOT_STATION_IDS.has(id)) continue;
        const place = LAKE_CONFIGS[location]?.coordinates;
        const station = stations.get(id);
        const distance = place && station ? miles([place.lat, place.lng], position(station)) : NaN;
        const limit = id === primary ? MAX_OWN_MILES : MAX_SUPPORTING_MILES;
        if (!(distance <= limit)) tooFar.push(`${location} ${id}: ${distance} miles`);
        checked++;
      }
    }
    expect(tooFar).toEqual([]);
    expect(checked).toBeGreaterThan(50);
  });
});
