import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import nws from './fixtures/nws-station-positions-2026-12-27.json';
import udot from './fixtures/udot-2026-12-27.json';
import { LAKE_STATIONS } from '../../api/lib/stations.js';
import { STATION_REGISTRY } from '../../packages/weather/src/config/stationRegistry.js';
import { LAKE_CONFIGS } from '../../packages/weather/src/config/lakeStations.js';
import { currentReading } from '../../api/lib/currentReading.js';
import { CONFIRMED_STATION_POSITIONS, LAKE_POSITIONS, PUBLISHED_STATION_POSITIONS, isOwnStationNearby, milesToOwnStation } from '../../api/lib/stationDistance.js';

const lakes = Object.keys(LAKE_STATIONS);
const blocked = lakes.filter((lake) => !isOwnStationNearby(lake));

describe('distance from each lake to its own station', () => {
  it('is over 15 miles for these lakes', () => {
    const tooFar = Object.fromEntries(blocked
      .filter((lake) => milesToOwnStation(lake) != null)
      .map((lake) => [lake, Math.round(milesToOwnStation(lake))]));
    expect(tooFar).toEqual({
      'fish-lake': 95, 'otter-creek': 75, piute: 67, minersville: 37, panguitch: 24, // Cedar City Airport
      starvation: 52, 'green-c': 37, 'green-a': 33, 'green-b': 33, // Vernal Airport
      'stockton-bar': 31, 'weber-middle': 31, echo: 31, rockport: 30, 'rush-lake': 28, grantsville: 28, 'weber-lower': 24, 'east-canyon': 21, // Salt Lake City Airport
      scofield: 24, // Price Airport
      'weber-upper': 18, // Heber Airport
    });
  });

  it('is unknown for these, which counts as too far', () => {
    expect(blocked.filter((lake) => milesToOwnStation(lake) == null).sort()).toEqual([
      'flaming-gorge', 'utah-lake-mm19', 'utah-lake-zigzag', // station not listed by NWS or UDOT
    ]);
  });

  it('is under 13.2 miles for every other lake', () => {
    const allowed = lakes.filter(isOwnStationNearby);
    expect(allowed).toHaveLength(33);
    expect(allowed.filter((lake) => milesToOwnStation(lake) > 10).sort()).toEqual(['hyrum', 'quail-creek', 'yuba']);
    expect(Math.max(...allowed.map(milesToOwnStation))).toBeLessThan(13.2);
  });

  it('is a tenth of a mile for Deer Creek, whose station Tyler Lyon confirmed', () => {
    expect(milesToOwnStation('deer-creek')).toBeCloseTo(0.1, 1);
    const { lat, lng } = STATION_REGISTRY.TEMPEST_DC;
    expect(CONFIRMED_STATION_POSITIONS).toEqual({ TEMPEST_DC: [lat, lng] });
  });

  describe("any other station with only the app's saved position", () => {
    const used = Object.values(LAKE_STATIONS).map((config) => config.primary);
    const savedOnly = [...new Set([...Object.keys(STATION_REGISTRY), ...used])]
      .filter((id) => id !== 'TEMPEST_DC' && !PUBLISHED_STATION_POSITIONS[id]);
    const { primary } = LAKE_STATIONS['deer-creek'];
    afterEach(() => { LAKE_STATIONS['deer-creek'].primary = primary; });

    it('includes the two that lakes use as their own', () => {
      expect(savedOnly.filter((id) => used.includes(id)).sort()).toEqual(['KFGR', 'UID28']);
    });
    it.each(savedOnly)('is not proof of calm: %s', (id) => {
      LAKE_STATIONS['deer-creek'].primary = id;
      const calm = { stationId: id, windSpeed: 1, windGust: 1, source: 'nws', observedAt: new Date().toISOString() };
      expect(milesToOwnStation('deer-creek')).toBeNull();
      expect(currentReading([calm], 'deer-creek')).toBeNull();
    });
  });

  it.each(['gunlock', 'no-such-lake', undefined])('is not close enough for a place with no station: %s', (lake) => {
    expect(isOwnStationNearby(lake)).toBe(false);
    expect(currentReading([{ stationId: undefined, windSpeed: 1, source: 'nws', observedAt: new Date().toISOString() }], lake)).toBeNull();
  });
});

describe('positions the distances are measured from', () => {
  const near = ([lat1, lng1], [lat2, lng2]) => Math.abs(lat1 - lat2) < 0.001 && Math.abs(lng1 - lng2) < 0.001;

  it.each(Object.keys(PUBLISHED_STATION_POSITIONS))('%s is where NWS or UDOT publishes it', (id) => {
    const published = [
      nws.stations[id],
      ...udot.stations.filter((s) => near(PUBLISHED_STATION_POSITIONS[id], [s.Latitude, s.Longitude])).map((s) => [s.Latitude, s.Longitude]),
    ].filter(Boolean);
    expect(published.some((position) => near(PUBLISHED_STATION_POSITIONS[id], position))).toBe(true);
  });

  it('matches LAKE_CONFIGS for every lake it has', () => {
    const wrong = lakes.filter((lake) => LAKE_CONFIGS[lake]?.coordinates).filter((lake) => {
      const { lat, lng } = LAKE_CONFIGS[lake].coordinates;
      return !near(LAKE_POSITIONS[lake] ?? [], [lat, lng]);
    });
    expect(wrong).toEqual([]);
    expect(Object.keys(LAKE_POSITIONS).sort()).toEqual([...lakes].sort());
  });

  it('matches the fishing page for the Weber River', () => {
    const page = readFileSync(new URL('../../apps/water/src/components/FishingMode.jsx', import.meta.url), 'utf8');
    for (const place of ['weber-upper', 'weber-middle', 'weber-lower']) {
      const [, lat, lng] = page.match(new RegExp(`id: '${place}',[\\s\\S]*?coordinates: \\{ lat: ([\\d.]+), lng: (-[\\d.]+) \\}`));
      expect(LAKE_POSITIONS[place]).toEqual([Number(lat), Number(lng)]);
    }
  });
});
