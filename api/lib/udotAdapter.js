/**
 * UDOT RWIS (Road Weather Information System) Adapter
 *
 * Fetches weather station data from UDOT's free traffic API and returns
 * it in Synoptic-compatible format. Requires a free developer key from
 * https://dev.udottraffic.utah.gov/developers/doc
 */

import { fetchUdotRoadStations } from './udotRoadsFeed.js';
import { MAX_READING_AGE_MS } from './currentReading.js';

const COMPASS_TO_DEG = {
  N: 0, NNE: 22.5, NE: 45, ENE: 67.5,
  E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
  S: 180, SSW: 202.5, SW: 225, WSW: 247.5,
  W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
};

/**
 * Our station ID → UDOT's full StationName.
 *
 * Matched on the whole name, never part of it: "power" once matched Powerhouse
 * for Powder Mountain, 56 miles away. If UDOT renames a station it has no
 * reading until this list is updated. Names are from UDOT's public list and
 * agree with the National Weather Service position for each ID, except UTCHL
 * and UT7, which NWS does not list.
 */
const UDOT_STATION_NAMES = {
  UTDCD:  'US-189 @ Deer Creek Dam',
  UTLPC:  'US-189 @ Lower Provo Canyon',
  UTPCY:  'US-189 Provo Canyon',
  UTCHL:  'US-189 @ Charleston',
  UTORM:  'I-15 @ Orem',
  UTPCR:  'Pioneer Crossing',
  UT1:    'I-80 @ Wahsatch',
  UT7:    'I-15 @ Bluffdale',
  UTPRB:  'SR-131 @ MP 0.5 Porter Rockwell Bridge',
  UTRVT:  'SR-154 @ SR-71',
  UTLAK:  'SR-68 @ MP 16 Mosida',
  UTHEB:  'US-40 @ Heber',
  UTSLD:  'US-6 @ Soldier Summit',
  UTLMP:  'I-15 @ MP 215 Lampson Canyon',
  UTRKY:  'I-15 @ MP 241 Rocky Ridge',
  UTSCI:  'I-15 @ Scipio Summit',
  UTANT:  'I-15 @ MP 333 Antelope Drive',
  UTFRW:  'I-15 @ MP 350 Farr West',
  UTGRC:  'US-89 @ MP 498 Garden City',
  UTLTS:  'SR-30 @ MP 124 Laketown Summit',
  UTPVD:  'SR-39 @ MP 14 Pineview Dam',
  UTHUN:  'SR-39 @ MP 17.5 Huntsville',
  UTPOW:  'SR-158 @ MP 11.5 Powder Mountain',
  UTMON:  'SR-39 @ MP 46 Monte Cristo',
  UTCOP:  'US-40 @ MP 41 Co-Op Creek',
  UTDAN:  'US-40 @ Daniels Summit',
  UTALP:  'I-15 @ Alpine Pt of Mtn',
};

const UDOT_STATION_IDS = new Set(Object.keys(UDOT_STATION_NAMES));

function isUdotStation(stid) {
  return UDOT_STATION_IDS.has(stid);
}

// UDOT's own list has stray spaces, such as "US-189 Provo Canyon ".
const normalizeName = (name) => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** The station's row, or the reason it has no usable reading. */
function findUdotStation(allStations, stationId) {
  const name = UDOT_STATION_NAMES[stationId];
  if (!name) return { problem: 'not a configured UDOT station' };

  const matches = allStations.filter(s => normalizeName(s.StationName) === normalizeName(name));
  if (matches.length === 0) return { problem: `UDOT has no station named "${name}"` };
  if (matches.length > 1) return { problem: `UDOT has ${matches.length} stations named "${name}"` };

  // A broken station stays in the feed with its last reading, sometimes for months.
  // With no time we can't tell, so the reading is kept: dropping it could hide a
  // severe gust. currentReading() rejects it as proof of calm.
  const observedAt = readingTime(matches[0]);
  if (observedAt && Math.abs(Date.now() - observedAt) > MAX_READING_AGE_MS) {
    return { problem: `"${name}" has no reading from the last hour` };
  }
  return { station: matches[0] };
}

function readingTime({ LastUpdated }) {
  const time = new Date(LastUpdated ? LastUpdated * 1000 : NaN);
  return Number.isNaN(time.getTime()) ? null : time;
}

// A numeric 0 is a real calm reading, not a missing one.
function windValue(raw) {
  const mph = parseFloat(raw);
  return Number.isFinite(mph) ? mph : null;
}

function convertUdotToSynoptic(udotStation, synopticId) {
  const observedAt = readingTime(udotStation)?.toISOString() ?? null;

  const windDir = COMPASS_TO_DEG[udotStation.WindDirection] ?? null;
  const windSpeed = windValue(udotStation.WindSpeedAvg);
  const windGust = windValue(udotStation.WindSpeedGust);
  const airTemp = udotStation.AirTemperature ? parseFloat(udotStation.AirTemperature) : null;
  const humidity = udotStation.RelativeHumidity ? parseFloat(udotStation.RelativeHumidity) : null;

  return {
    STID: synopticId,
    NAME: udotStation.StationName || synopticId,
    LATITUDE: udotStation.Latitude ? String(udotStation.Latitude) : '',
    LONGITUDE: udotStation.Longitude ? String(udotStation.Longitude) : '',
    ELEVATION: '',
    STATUS: 'ACTIVE',
    OBSERVATIONS: {
      date_time: observedAt,
      wind_speed_value_1: { value: windSpeed, date_time: observedAt },
      wind_direction_value_1: { value: windDir, date_time: observedAt },
      wind_gust_value_1: { value: windGust, date_time: observedAt },
      air_temp_value_1: { value: airTemp, date_time: observedAt },
      relative_humidity_value_1: { value: humidity, date_time: observedAt },
      altimeter_value_1: { value: null, date_time: observedAt },
      sea_level_pressure_value_1: { value: null, date_time: observedAt },
    },
    _source: 'udot',
  };
}

async function fetchUdotLatest(stationIds, apiKey) {
  if (!apiKey) return [];

  try {
    const allStations = await fetchUdotRoadStations(apiKey);
    const results = [];
    const problems = [];

    for (const stationId of stationIds) {
      const { station, problem } = findUdotStation(allStations, stationId);
      if (station) results.push(convertUdotToSynoptic(station, stationId));
      else problems.push(`${stationId}: ${problem}`);
    }

    if (problems.length > 0) console.warn(`[UDOT] No reading used for ${problems.join('; ')}`);
    return results;
  } catch {
    console.error('[UDOT] upstream catalog unavailable');
    return [];
  }
}

export { isUdotStation, fetchUdotLatest, UDOT_STATION_IDS };
