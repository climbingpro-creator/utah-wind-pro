/**
 * What counts as a current reading, for messages that send people onto the water.
 *
 * "Flat water right now" is only true if the lake's own station measured it
 * recently and is close enough to speak for it. A missing reading, another
 * lake's station, an estimate from a neighboring station, a forecast or a model
 * value is not evidence of calm.
 */

import { getLakeConfig } from './stations.js';
import { isOwnStationNearby } from './stationDistance.js';

// Airport stations usually report hourly, so a shorter limit would drop good
// readings. A longer one could describe water from before the wind arrived.
export const MAX_READING_AGE_MS = 60 * 60 * 1000;

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

// Allowlist, so a new substitute source is not trusted by default.
// 'open-meteo' is a model stored under real station IDs. 'ambient' is stamped
// with the time we asked for it, so its age is unknown.
const MEASURED_SOURCES = new Set(['nws', 'udot', 'synoptic', 'tempest', 'wu-pws']);

const GLASS_MAX_SPEED = 4;
const GLASS_MAX_GUST = 6;

/**
 * @param {Array} stations  readings in the obs snapshot format written by 1-ingest
 * @param {string} lakeId  read from the lake's own station (config.primary)
 * @returns {{speed: number, gust: number|null}|null} null when nothing current was measured nearby
 */
export function currentReading(stations, lakeId, now = Date.now()) {
  if (!isOwnStationNearby(lakeId)) return null;
  const stationId = getLakeConfig(lakeId).primary;
  const s = stations?.find(r => r.stationId === stationId);
  if (!s || !Number.isFinite(s.windSpeed) || s.windSpeed < 0) return null;
  if (s.windGust < 0) return null; // a sensor error code, so the speed can't be trusted either
  if (!MEASURED_SOURCES.has(s.source)) return null;

  const age = now - new Date(s.observedAt ?? NaN).getTime();
  if (!(age <= MAX_READING_AGE_MS && age >= -MAX_CLOCK_SKEW_MS)) return null;

  return { speed: s.windSpeed, gust: Number.isFinite(s.windGust) ? s.windGust : null };
}

/** Same check for stations straight from the NWS, UDOT and Synoptic fetchers. */
export function currentReadingFromLive(stations, lakeId, now = Date.now()) {
  return currentReading((stations || []).map(s => {
    const speed = s.OBSERVATIONS?.wind_speed_value_1;
    return {
      stationId: s.STID,
      windSpeed: speed?.value,
      windGust: s.OBSERVATIONS?.wind_gust_value_1?.value,
      observedAt: speed?.date_time ?? s.OBSERVATIONS?.date_time,
      source: s._source || 'synoptic',
    };
  }), lakeId, now);
}

/** A missing gust is allowed: NWS leaves it blank when the wind is not gusty. */
export function isGlass(reading) {
  return reading != null
    && reading.speed < GLASS_MAX_SPEED
    && (reading.gust == null || reading.gust < GLASS_MAX_GUST);
}
