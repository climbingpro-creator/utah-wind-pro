/**
 * How far each lake is from the station we treat as its own (config.primary).
 *
 * Used only for calm-water pushes. A station many miles away can be calm while
 * the lake is not, so past the limit it is no evidence of flat water.
 */

import { getLakeConfig } from './stations.js';

export const MAX_CALM_STATION_MILES = 15;

// Positions as published by UDOT for its stations and by the National Weather
// Service (api.weather.gov/stations/{id}) for the rest, read 2026-12-27.
// Don't copy these from the other station tables in this repo: many of those
// are more than 10 miles off. A station neither one lists has an unknown distance,
// so its lakes get no calm-water push. Today: UID28 and KFGR.
export const PUBLISHED_STATION_POSITIONS = {
  KPVU: [40.2239, -111.7253],
  AMFKM: [40.3401, -111.801],
  KHCR: [40.4774, -111.433],
  KSLC: [40.7707, -111.965],
  UR328: [41.4457, -112.0518],
  UTPVD: [41.2537, -111.8413],
  KLGU: [41.7865, -111.8519],
  UTGRC: [41.9466, -111.3986],
  UTCOP: [40.2418, -111.1771],
  RVZU1: [40.1178, -111.2804],
  SKY: [39.6362, -111.3286],
  KVEL: [40.443, -109.5127],
  UTLMP: [39.5944, -111.9161],
  KPUC: [39.6089, -110.7555],
  KCDC: [37.7067, -113.097],
  UTSHR: [37.0993, -113.3779],
  KSGU: [37.0451, -113.5056],
  KPGA: [36.9206, -111.4481],
  UP218: [41.1994, -110.8563],
  FPS: [40.4569, -111.9048],
  UTALP: [40.4497, -111.9116],
  UTPOW: [41.3788, -111.7841],
  UTMON: [41.4446, -111.5056],
};

// Stations NWS and UDOT don't list, whose position in this app a person has confirmed.
// This is the only way to accept one. Say who confirmed it and when.
export const CONFIRMED_STATION_POSITIONS = {
  // Barbed Wire Beach. Tyler Lyon confirmed on 2026-12-27 that this station is at Deer Creek.
  TEMPEST_DC: [40.4588, -111.4727],
};

// The same points as LAKE_CONFIGS in packages/weather, which plain Node can't import.
export const LAKE_POSITIONS = {
  'utah-lake-zigzag': [40.3027, -111.88],
  'utah-lake-lincoln': [40.1437, -111.8019],
  'utah-lake-sandy': [40.1705, -111.7457],
  'utah-lake-vineyard': [40.3177, -111.7647],
  'utah-lake-mm19': [40.1987, -111.8865],
  'utah-lake': [40.2369, -111.7388],
  'deer-creek': [40.4583, -111.4741],
  jordanelle: [40.599, -111.4302],
  'east-canyon': [40.892, -111.594],
  echo: [40.9645, -111.438],
  rockport: [40.783, -111.3955],
  'willard-bay': [41.3686, -112.0772],
  pineview: [41.2552, -111.8484],
  hyrum: [41.6225, -111.868],
  'bear-lake': [41.96, -111.302],
  'strawberry-ladders': [40.185, -111.16],
  'strawberry-bay': [40.175, -111.18],
  'strawberry-soldier': [40.12, -111.1],
  'strawberry-view': [40.165, -111.11],
  'strawberry-river': [40.145, -111.135],
  'skyline-drive': [39.6155, -111.3027],
  strawberry: [40.1783, -111.1952],
  'provo-lower': [40.334, -111.6105],
  'provo-middle': [40.5128, -111.464],
  'provo-upper': [40.567, -111.358],
  'green-a': [40.914, -109.422],
  'green-b': [40.905, -109.395],
  'green-c': [40.825, -109.025],
  starvation: [40.1855, -110.4415],
  steinaker: [40.5262, -109.534],
  'red-fleet': [40.5748, -109.4635],
  'flaming-gorge': [41.0385, -109.5725],
  yuba: [39.405, -111.928],
  scofield: [39.7865, -111.1518],
  'otter-creek': [38.352, -111.987],
  'fish-lake': [38.5462, -111.7135],
  minersville: [38.213, -112.874],
  piute: [38.328, -112.162],
  panguitch: [37.713, -112.653],
  'sand-hollow': [37.1072, -113.385],
  'quail-creek': [37.192, -113.378],
  'lake-powell': [37.0173, -111.4858],
  'sulfur-creek': [41.095, -110.955],
  'rush-lake': [40.5, -112.37],
  grantsville: [40.59, -112.44],
  'potm-south': [40.445, -111.915],
  'potm-north': [40.46, -111.9],
  inspo: [40.3, -111.64],
  'west-mountain': [40.1, -111.8],
  'stockton-bar': [40.44, -112.37],
  'powder-mountain': [41.38, -111.78],
  'monte-cristo': [41.45, -111.5],

  // Not in LAKE_CONFIGS. From apps/water/src/components/FishingMode.jsx.
  'weber-upper': [40.725, -111.355],
  'weber-middle': [40.895, -111.401],
  'weber-lower': [41.04, -111.665],
};

/** @returns {number|null} miles, or null when either position is unknown */
export function milesToOwnStation(lakeId) {
  const lake = LAKE_POSITIONS[lakeId];
  const stationId = getLakeConfig(lakeId)?.primary;
  const station = PUBLISHED_STATION_POSITIONS[stationId] ?? CONFIRMED_STATION_POSITIONS[stationId];
  if (!lake || !station) return null;

  const rad = Math.PI / 180;
  const [lat1, lng1] = lake;
  const [lat2, lng2] = station;
  const h = Math.sin((lat2 - lat1) * rad / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 7918 * Math.asin(Math.sqrt(h));
}

/** An unknown distance is not close enough. */
export function isOwnStationNearby(lakeId) {
  const miles = milesToOwnStation(lakeId);
  return miles != null && miles <= MAX_CALM_STATION_MILES;
}
