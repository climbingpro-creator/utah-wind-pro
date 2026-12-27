import { describe, expect, it } from 'vitest';
import nws from './fixtures/nws-station-positions-2026-12-27.json';
import udot from './fixtures/udot-2026-12-27.json';
import { LAKE_STATIONS } from '../../api/lib/stations.js';
import { LAKE_CONFIGS } from '../../packages/weather/src/config/lakeStations.js';
import { currentReading } from '../../api/lib/currentReading.js';
import { LAKE_POSITIONS, MAX_CALM_STATION_MILES, PUBLISHED_STATION_POSITIONS, isOwnStationNearby, milesToOwnStation } from '../../api/lib/stationDistance.js';

const lakes = Object.keys(LAKE_STATIONS);
const blocked = lakes.filter((lake) => !isOwnStationNearby(lake));

describe('distance from each lake to its own station', () => {
  it('is over 15 miles for these lakes', () => {
    const tooFar = Object.fromEntries(blocked
      .filter((lake) => milesToOwnStation(lake) != null)
      .map((lake) => [lake, Math.round(milesToOwnStation(lake))]));
    expect(tooFar).toEqual({
      'fish-lake': 95, 'otter-creek': 69, piute: 63, minersville: 40, panguitch: 24, // Cedar City Airport
      starvation: 52, 'green-c': 37, 'green-a': 33, 'green-b': 33, // Vernal Airport
      'rush-lake': 33, grantsville: 32, 'stockton-bar': 31, echo: 31, rockport: 30, 'east-canyon': 21, // Salt Lake City Airport
      scofield: 24, // Price Airport
      yuba: 20, // Lampson Canyon, I-15
    });
  });

  it('is unknown for these, which counts as too far', () => {
    expect(blocked.filter((lake) => milesToOwnStation(lake) == null).sort()).toEqual([
      'deer-creek', 'flaming-gorge', 'utah-lake-mm19', 'utah-lake-zigzag', // station not listed by NWS or UDOT
      'weber-lower', 'weber-middle', 'weber-upper', // no saved position for the location
    ]);
  });

  it('is under 13 miles for every other lake, so none sits near the limit', () => {
    const allowed = lakes.filter(isOwnStationNearby);
    expect(allowed).toHaveLength(31);
    expect(Math.max(...allowed.map(milesToOwnStation))).toBeLessThan(13);
    expect(Math.min(...blocked.map(milesToOwnStation).filter((miles) => miles != null))).toBeGreaterThan(MAX_CALM_STATION_MILES + 4);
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

  it('matches LAKE_CONFIGS for every lake, except eight whose saved point is off the water', () => {
    const placed = lakes.filter((lake) => LAKE_CONFIGS[lake]?.coordinates);
    expect(Object.keys(LAKE_POSITIONS).sort()).toEqual(placed.sort());
    const moved = placed.filter((lake) => {
      const { lat, lng } = LAKE_CONFIGS[lake].coordinates;
      return !near(LAKE_POSITIONS[lake], [lat, lng]);
    });
    expect(moved.sort()).toEqual(['grantsville', 'minersville', 'otter-creek', 'piute', 'red-fleet', 'rush-lake', 'sulfur-creek', 'yuba']);
  });
});
