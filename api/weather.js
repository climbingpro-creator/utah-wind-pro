/**
 * Vercel Serverless Function — API proxy for weather data
 * Keeps API keys on the server, never exposed to the client.
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * NATIONWIDE FREE WEATHER DATA — NO SYNOPTIC/MESOWEST REQUIRED
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * Routes:
 *   GET /api/weather?source=radial&lat=40.35&lng=-111.90  ← NATIONWIDE FREE radial search
 *   GET /api/weather?source=ambient
 *   GET /api/weather?source=wu-nearby&lat=40.35&lon=-111.90
 *   GET /api/weather?source=wu-pws&stationIds=KUTSARAT50,KUTSARAT88
 *   GET /api/weather?source=wu-pws-history&stationId=KUTSARAT50
 *   GET /api/weather?source=synoptic&stids=FPS,KSLC,...  (legacy, avoid)
 *   GET /api/weather?source=synoptic-history&stids=FPS,KSLC,...&hours=3  (legacy, avoid)
 *
 * The `radial` source is 100% FREE and works NATIONWIDE + WORLDWIDE:
 * 
 *   US COVERAGE (in priority order):
 *   1. Weather Underground PWS — 250,000+ personal weather stations nationwide (WU_API_KEY)
 *   2. NWS ASOS/AWOS — ANY US airport dynamically discovered via api.weather.gov (FREE)
 *   3. UDOT RWIS — Utah road weather stations (UDOT_API_KEY)
 *   4. Ambient Weather — Our personal weather stations (AMBIENT_API_KEY)
 *   5. Open-Meteo — Fallback if all US sources fail (FREE)
 * 
 *   INTERNATIONAL COVERAGE:
 *   - Open-Meteo provides global weather data (FREE, no key required)
 * 
 * ZERO Synoptic/MesoWest API calls for radial searches.
 */

import { splitStations, fetchNwsLatest, fetchNwsHistory } from './lib/nwsAdapter.js';
import { isUdotStation, fetchUdotLatest } from './lib/udotAdapter.js';
import { checkRateLimit } from './lib/redis.js';
import { discoverAndFetchMulti } from './lib/nwsDiscovery.js';

import { fetchUdotRoadStations } from './lib/udotRoadsFeed.js';
import { fetchUdotCameras } from './lib/udotCameras.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const rl = await checkRateLimit(`weather:${clientIp}`);
  if (rl.limited) {
    res.setHeader('Retry-After', '10');
    return res.status(429).json({ error: 'Rate limit exceeded. Try again shortly.' });
  }

  const { source, stids, hours } = req.query;

  try {
    if (source === 'ambient') {
      return await handleAmbient(res);
    } else if (source === 'ambient-history') {
      return await handleAmbientHistory(res, req.query);
    } else if (source === 'radial-multi') {
      return await handleRadialMulti(res, req.query);
    } else if (source === 'radial') {
      return await handleRadialFree(res, req.query);
    } else if (source === 'synoptic-radial') {
      return await handleSynopticRadial(res, req.query);
    } else if (source === 'synoptic') {
      return await handleSynopticLatest(res, stids);
    } else if (source === 'synoptic-history') {
      return await handleSynopticHistory(res, stids, hours);
    } else if (source === 'wu-nearby') {
      return await handleWuNearby(res, req.query);
    } else if (source === 'wu-pws') {
      return await handleWuPwsCurrent(res, req.query);
    } else if (source === 'wu-pws-history') {
      return await handleWuPwsHistory(res, req.query);
    } else if (source === 'wu-pws-date') {
      return await handleWuPwsDate(res, req.query);
    } else if (source === 'wu-pws-dense') {
      return await handleWuPwsDense(res, req.query);
    } else if (source === 'stations-dense') {
      return await handleStationsDense(res, req.query);
    } else if (source === 'udot-roads') {
      return await handleUdotRoads(res);
    } else if (source === 'udot-cameras') {
      return await handleUdotCameras(res);
    } else {
      return res.status(400).json({ error: 'Invalid source. Use: ambient, ambient-history, radial, radial-multi, synoptic, synoptic-radial, synoptic-history, wu-nearby, wu-pws, wu-pws-history, wu-pws-dense, stations-dense, udot-roads, udot-cameras' });
    }
  } catch (error) {
    console.error(`[API Proxy] ${source} error:`, error.message);
    return res.status(502).json({
      error: 'Upstream API error',
      source,
    });
  }
}

async function handleUdotRoads(res) {
  try {
    const stations = await fetchUdotRoadStations(process.env.UDOT_API_KEY);
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({ stationCount: stations.length, stations });
  } catch (err) {
    const status = err.code === 'NO_KEY' ? 500 : 502;
    return res.status(status).json({
      error: err.code === 'NO_KEY' ? 'UDOT_API_KEY not configured' : 'UDOT feed failed',
    });
  }
}

async function handleUdotCameras(res) {
  try {
    const cameras = await fetchUdotCameras(process.env.UDOT_API_KEY);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({ cameraCount: cameras.length, cameras });
  } catch (err) {
    const status = err.code === 'NO_KEY' ? 500 : 502;
    return res.status(status).json({
      error: err.code === 'NO_KEY' ? 'UDOT_API_KEY not configured' : 'UDOT camera feed failed',
    });
  }
}

async function handleAmbientHistory(res, query) {
  const apiKey = process.env.AMBIENT_API_KEY;
  const appKey = process.env.AMBIENT_APP_KEY;
  if (!apiKey || !appKey) {
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(503).json({ error: 'Ambient Weather API keys not configured', retry: false });
  }

  const macAddress = '48:3F:DA:54:2C:6E';
  const limit = Math.min(parseInt(query.limit) || 288, 288);
  const params = new URLSearchParams({
    apiKey,
    applicationKey: appKey,
    limit: String(limit),
  });

  // Optional: fetch a specific date range using endDate param
  if (query.endDate) {
    params.set('endDate', query.endDate);
  }

  const url = `https://api.ambientweather.net/v1/devices/${macAddress}?${params}`;
  const response = await fetch(url);

  if (!response.ok) {
    const status = response.status;
    if (status === 429) {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({ error: 'Rate limited by Ambient Weather' });
    }
    return res.status(status).json({ error: `Ambient API returned ${status}` });
  }

  const data = await response.json();
  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
  return res.status(200).json(data);
}

async function handleAmbient(res) {
  const apiKey = process.env.AMBIENT_API_KEY;
  const appKey = process.env.AMBIENT_APP_KEY;

  if (!apiKey || !appKey) {
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(503).json({ error: 'Ambient Weather API keys not configured', retry: false });
  }

  const url = `https://rt.ambientweather.net/v1/devices?apiKey=${apiKey}&applicationKey=${appKey}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(6000) });

  if (!response.ok) {
    const status = response.status;
    if (status === 429) {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({ error: 'Rate limited by Ambient Weather' });
    }
    return res.status(status).json({ error: `Ambient API returned ${status}` });
  }

  const data = await response.json();
  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=30');
  return res.status(200).json(data);
}

// ─── FREE Radial Weather (NWS + UDOT + Ambient — NO SYNOPTIC) ─────────────
// Returns the nearest weather station to a GPS coordinate using only free sources.

const RADIAL_STATIONS = [
  // NWS Airport Stations (FREE via api.weather.gov)
  { id: 'KSLC', name: 'Salt Lake City Intl Airport', lat: 40.7884, lng: -111.9778, source: 'nws' },
  { id: 'KPVU', name: 'Provo Municipal Airport', lat: 40.2192, lng: -111.7235, source: 'nws' },
  { id: 'KHCR', name: 'Heber City Municipal Airport', lat: 40.4822, lng: -111.4289, source: 'nws' },
  { id: 'KOGD', name: 'Ogden-Hinckley Airport', lat: 41.1961, lng: -112.0122, source: 'nws' },
  { id: 'KLGU', name: 'Logan-Cache Airport', lat: 41.7912, lng: -111.8522, source: 'nws' },
  { id: 'KHIF', name: 'Hill Air Force Base', lat: 41.1239, lng: -111.9731, source: 'nws' },
  { id: 'KVEL', name: 'Vernal Regional Airport', lat: 40.4409, lng: -109.5099, source: 'nws' },
  { id: 'KPUC', name: 'Price Carbon County Airport', lat: 39.6147, lng: -110.7514, source: 'nws' },
  { id: 'KSGU', name: 'St George Regional Airport', lat: 37.0364, lng: -113.5103, source: 'nws' },
  { id: 'KPGA', name: 'Page Municipal Airport', lat: 36.9261, lng: -111.4483, source: 'nws' },
  { id: 'KCDC', name: 'Cedar City Regional Airport', lat: 37.7011, lng: -113.0989, source: 'nws' },
  { id: 'KFGR', name: 'Flaming Gorge (Dutch John)', lat: 40.9159, lng: -109.3928, source: 'nws' },
  { id: 'KBMC', name: 'Brigham City Airport', lat: 41.5524, lng: -112.0622, source: 'nws' },
  
  // UDOT RWIS Stations (FREE via udottraffic.utah.gov)
  { id: 'UTDCD', name: 'Deer Creek Dam', lat: 40.4097, lng: -111.5097, source: 'udot' },
  { id: 'UTLPC', name: 'Lower Provo Canyon', lat: 40.3500, lng: -111.6000, source: 'udot' },
  { id: 'UTPCY', name: 'Provo Canyon', lat: 40.3300, lng: -111.5500, source: 'udot' },
  { id: 'UTCHL', name: 'Charleston', lat: 40.4700, lng: -111.4700, source: 'udot' },
  { id: 'UTORM', name: 'Orem', lat: 40.2969, lng: -111.6946, source: 'udot' },
  { id: 'UTPCR', name: 'Point of the Mountain', lat: 40.4500, lng: -111.9100, source: 'udot' },
  { id: 'UT7', name: 'American Fork', lat: 40.3770, lng: -111.7958, source: 'udot' },
  { id: 'UTPRB', name: 'Price', lat: 39.5994, lng: -110.8107, source: 'udot' },
  { id: 'UTRVT', name: 'Riverton', lat: 40.5219, lng: -111.9391, source: 'udot' },
  { id: 'UTLAK', name: 'Lake Point', lat: 40.6886, lng: -112.2108, source: 'udot' },
  { id: 'UTHEB', name: 'Heber', lat: 40.5070, lng: -111.4130, source: 'udot' },
  { id: 'UTSLD', name: 'Soldier Summit', lat: 39.9300, lng: -111.0900, source: 'udot' },
  { id: 'UTCOP', name: 'Daniels Pass', lat: 40.3200, lng: -111.2500, source: 'udot' },
  { id: 'UTALP', name: 'Alpine', lat: 40.4530, lng: -111.7580, source: 'udot' },
  
  // Ambient Weather PWS (FREE via our own meters)
  { id: 'PWS', name: 'Saratoga Springs PWS', lat: 40.3500, lng: -111.9000, source: 'ambient', mac: '48:3F:DA:54:2C:6E' },
  
  // Weather Underground PWS — VIP Flight Park Proxies (FREE via WU_API_KEY)
  // These stations provide FREE alternatives to the paid MesoWest FPS/UTALP stations
  // KUTLEHI111: Primary FPS shadow — validated ~1.0 speed ratio vs ridge-mounted FPS
  { id: 'KUTLEHI111', name: 'Lehi (FPS Shadow)', lat: 40.454, lng: -111.892, source: 'wu-pws', speedRatio: 1.0, shadowsStation: 'FPS' },
  { id: 'KUTLEHI160', name: 'Lehi S', lat: 40.447, lng: -111.889, source: 'wu-pws', speedRatio: 1.1 },
  // North Flow corridor — shadows UTALP for PotM North
  { id: 'KUTDRAPE132', name: 'Draper E (UTALP Shadow)', lat: 40.480, lng: -111.884, source: 'wu-pws', speedRatio: 1.0, shadowsStation: 'UTALP' },
  { id: 'KUTDRAPE59', name: 'Draper W', lat: 40.477, lng: -111.883, source: 'wu-pws', speedRatio: 1.0 },
  { id: 'KUTRIVER67', name: 'Riverton', lat: 40.489, lng: -111.919, source: 'wu-pws', speedRatio: 1.1 },
  { id: 'KUTBLUFF18', name: 'Bluffdale', lat: 40.492, lng: -111.935, source: 'wu-pws', speedRatio: 0.99 },
  // Alpine stations — east bench early indicators
  { id: 'KUTALPIN3', name: 'Alpine W', lat: 40.444, lng: -111.769, source: 'wu-pws' },
  { id: 'KUTALPIN25', name: 'Alpine E', lat: 40.451, lng: -111.761, source: 'wu-pws' },
];

function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 3958.8; // Earth radius in miles
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Check if coordinates are outside the continental US
 */
function isOutsideUS(lat, lng) {
  // Continental US bounding box
  const US_BOUNDS = { minLat: 24.5, maxLat: 49.5, minLng: -125, maxLng: -66.5 };
  // Alaska
  const ALASKA_BOUNDS = { minLat: 51, maxLat: 72, minLng: -180, maxLng: -129 };
  // Hawaii
  const HAWAII_BOUNDS = { minLat: 18.5, maxLat: 22.5, minLng: -161, maxLng: -154 };
  
  if (lat >= US_BOUNDS.minLat && lat <= US_BOUNDS.maxLat && lng >= US_BOUNDS.minLng && lng <= US_BOUNDS.maxLng) return false;
  if (lat >= ALASKA_BOUNDS.minLat && lat <= ALASKA_BOUNDS.maxLat && lng >= ALASKA_BOUNDS.minLng && lng <= ALASKA_BOUNDS.maxLng) return false;
  if (lat >= HAWAII_BOUNDS.minLat && lat <= HAWAII_BOUNDS.maxLat && lng >= HAWAII_BOUNDS.minLng && lng <= HAWAII_BOUNDS.maxLng) return false;
  return true;
}

/**
 * Fetch weather from Open-Meteo (FREE global coverage)
 */
async function fetchOpenMeteoGlobal(lat, lng) {
  const OPEN_METEO_BASE = 'https://api.open-meteo.com/v1/forecast';
  const url = `${OPEN_METEO_BASE}?latitude=${lat}&longitude=${lng}` +
    '&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,' +
    'cloud_cover,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
    '&hourly=temperature_2m,relative_humidity_2m,precipitation_probability,weather_code,' +
    'cloud_cover,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
    '&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=2';

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data.current) return null;

    // Weather code to sky condition
    const WEATHER_CODE_MAP = {
      0: 'clear', 1: 'clear', 2: 'partly', 3: 'cloudy',
      45: 'cloudy', 48: 'cloudy',
      51: 'drizzle', 53: 'drizzle', 55: 'drizzle', 56: 'drizzle', 57: 'drizzle',
      61: 'rain', 63: 'rain', 65: 'rain', 66: 'rain', 67: 'rain',
      71: 'storm', 73: 'storm', 75: 'storm', 77: 'storm',
      80: 'rain', 81: 'rain', 82: 'rain', 85: 'storm', 86: 'storm',
      95: 'storm', 96: 'storm', 99: 'storm',
    };

    const weatherCodeToForecast = (code) => {
      const descriptions = {
        0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
        45: 'Foggy', 51: 'Light drizzle', 61: 'Slight rain', 63: 'Moderate rain',
        65: 'Heavy rain', 71: 'Slight snow', 80: 'Rain showers', 95: 'Thunderstorm',
      };
      return descriptions[code] || 'Unknown';
    };

    const degreesToCardinal = (deg) => {
      if (deg == null) return 'N';
      const dirs = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
      return dirs[Math.round(deg / 22.5) % 16];
    };

    // Build hourly forecast array
    const hourly = [];
    if (data.hourly?.time) {
      const maxHours = Math.min(data.hourly.time.length, 48);
      for (let i = 0; i < maxHours; i++) {
        hourly.push({
          startTime: data.hourly.time[i],
          time: data.hourly.time[i],
          temperature: data.hourly.temperature_2m?.[i],
          humidity: data.hourly.relative_humidity_2m?.[i],
          windSpeed: data.hourly.wind_speed_10m?.[i],
          windDirection: data.hourly.wind_direction_10m?.[i],
          windDirectionCardinal: degreesToCardinal(data.hourly.wind_direction_10m?.[i]),
          windGust: data.hourly.wind_gusts_10m?.[i],
          pressure: data.hourly.surface_pressure?.[i] ? data.hourly.surface_pressure[i] / 33.8639 : null,
          cloudCover: data.hourly.cloud_cover?.[i],
          precipChance: data.hourly.precipitation_probability?.[i],
          weatherCode: data.hourly.weather_code?.[i],
          sky: WEATHER_CODE_MAP[data.hourly.weather_code?.[i]] || 'partly',
          shortForecast: weatherCodeToForecast(data.hourly.weather_code?.[i]),
          source: 'open-meteo',
        });
      }
    }

    return {
      stationId: 'open-meteo',
      stationName: `Open-Meteo (${lat.toFixed(2)}, ${lng.toFixed(2)})`,
      latitude: lat,
      longitude: lng,
      distanceMiles: 0,
      source: 'open-meteo',
      windSpeed: data.current.wind_speed_10m,
      windDirection: data.current.wind_direction_10m,
      windDirectionCardinal: degreesToCardinal(data.current.wind_direction_10m),
      windGust: data.current.wind_gusts_10m,
      temperature: data.current.temperature_2m,
      humidity: data.current.relative_humidity_2m,
      pressure: data.current.surface_pressure ? data.current.surface_pressure / 33.8639 : null,
      cloudCover: data.current.cloud_cover,
      sky: WEATHER_CODE_MAP[data.current.weather_code] || 'partly',
      shortForecast: weatherCodeToForecast(data.current.weather_code),
      timestamp: data.current.time,
      dataSource: 'Open-Meteo Global',
      hourlyForecast: hourly,
    };
  } catch (err) {
    console.error('[OpenMeteo] Fetch error:', err.message);
    return null;
  }
}

/**
 * NATIONWIDE FREE Radial Weather Search
 * 
 * This endpoint provides weather data for ANY location in the US (and worldwide)
 * using 100% FREE data sources - NO Synoptic/MesoWest API required.
 * 
 * Data source priority:
 *   1. Weather Underground PWS (nationwide PWS network via WU_API_KEY)
 *   2. NWS ASOS/AWOS (any US airport via api.weather.gov - FREE)
 *   3. UDOT RWIS (Utah road stations - FREE with key)
 *   4. Ambient Weather (our personal stations)
 *   5. Open-Meteo (global fallback - FREE, no key)
 */
async function handleRadialFree(res, query) {
  const { lat, lng, radius } = query;
  if (!lat || !lng) {
    return res.status(400).json({ error: 'lat and lng parameters required' });
  }
  
  const targetLat = parseFloat(lat);
  const targetLng = parseFloat(lng);
  const maxRadius = Math.min(parseFloat(radius) || 100, 200);
  
  // Check if outside US — if so, use Open-Meteo directly (global coverage)
  const outsideUS = isOutsideUS(targetLat, targetLng);
  
  if (outsideUS) {
    console.log(`[Radial] International location — using Open-Meteo for ${targetLat.toFixed(3)}, ${targetLng.toFixed(3)}`);
    const openMeteoData = await fetchOpenMeteoGlobal(targetLat, targetLng);
    
    if (openMeteoData) {
      res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
      return res.status(200).json({
        station: openMeteoData,
        searchedCoords: { lat: targetLat, lng: targetLng },
        source: 'open-meteo',
        isInternational: true,
      });
    }
    
    return res.status(200).json({
      station: null,
      message: 'International location — Open-Meteo unavailable',
      searchedCoords: { lat: targetLat, lng: targetLng },
    });
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // US LOCATION: Try multiple FREE sources in parallel for best coverage
  // ═══════════════════════════════════════════════════════════════════════════
  
  const wuApiKey = process.env.WU_API_KEY;
  const udotKey = process.env.UDOT_API_KEY;
  const ambientApiKey = process.env.AMBIENT_API_KEY;
  const ambientAppKey = process.env.AMBIENT_APP_KEY;
  
  const fetchPromises = [];
  const sourceLabels = [];
  
  // 1. Weather Underground - discover nearby PWS stations NATIONWIDE
  if (wuApiKey) {
    fetchPromises.push(fetchWuNearbyStations(targetLat, targetLng, wuApiKey, maxRadius));
    sourceLabels.push('wu-pws');
  }
  
  // 2. NWS - find nearest airport (works for ANY US airport, not just our list)
  fetchPromises.push(fetchNearestNwsStation(targetLat, targetLng, maxRadius));
  sourceLabels.push('nws');
  
  // 3. Check our curated RADIAL_STATIONS list (includes UDOT, Ambient, known NWS)
  const stationsWithDistance = RADIAL_STATIONS.map(s => ({
    ...s,
    distanceMiles: haversineDistance(targetLat, targetLng, s.lat, s.lng),
  }))
    .filter(s => s.distanceMiles <= maxRadius)
    .sort((a, b) => a.distanceMiles - b.distanceMiles);
  
  if (stationsWithDistance.length > 0) {
    fetchPromises.push(fetchFromCuratedStations(stationsWithDistance.slice(0, 3), udotKey, ambientApiKey, ambientAppKey));
    sourceLabels.push('curated');
  }
  
  // Execute all fetches in parallel
  const results = await Promise.allSettled(fetchPromises);
  
  // Find the best result (closest station with valid wind data)
  let bestStation = null;
  let bestSource = null;
  let bestDistance = Infinity;
  
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === 'fulfilled' && results[i].value) {
      const station = results[i].value;
      const dist = station.distanceMiles ?? Infinity;
      
      // Prefer stations with wind data and closer distance
      if (station.windSpeed != null && dist < bestDistance) {
        bestStation = station;
        bestSource = sourceLabels[i];
        bestDistance = dist;
      } else if (!bestStation && (station.temperature != null || station.windSpeed != null)) {
        bestStation = station;
        bestSource = sourceLabels[i];
        bestDistance = dist;
      }
    }
  }
  
  if (bestStation) {
    console.log(`[Radial] Found station via ${bestSource}: ${bestStation.stationName || bestStation.stationId} at ${bestDistance.toFixed(1)} miles`);
    res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
    return res.status(200).json({
      station: bestStation,
      searchedCoords: { lat: targetLat, lng: targetLng },
      source: bestSource,
      distanceMiles: Math.round(bestDistance * 10) / 10,
    });
  }
  
  // All US sources failed — fall back to Open-Meteo
  console.log(`[Radial] All US sources failed — falling back to Open-Meteo for ${targetLat.toFixed(3)}, ${targetLng.toFixed(3)}`);
  const openMeteoFallback = await fetchOpenMeteoGlobal(targetLat, targetLng);
  
  if (openMeteoFallback) {
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({
      station: openMeteoFallback,
      searchedCoords: { lat: targetLat, lng: targetLng },
      source: 'open-meteo-fallback',
    });
  }
  
  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
  return res.status(200).json({
    station: null,
    message: `No weather stations found within ${maxRadius} miles`,
    searchedCoords: { lat: targetLat, lng: targetLng },
  });
}

/**
 * MULTI-STATION Radial Weather Search (replaces Synoptic/MesoWest)
 *
 * Returns ALL nearby stations from multiple free sources with IDW interpolation.
 * Designed to be the drop-in replacement for synoptic-radial.
 *
 * Response:
 *   { stations: [...], interpolated: {...}, model, confidence, stationCount, radiusMiles }
 */
async function handleRadialMulti(res, query) {
  const { lat, lng, radius } = query;
  if (!lat || !lng) {
    return res.status(400).json({ error: 'lat and lng parameters required' });
  }

  const targetLat = parseFloat(lat);
  const targetLng = parseFloat(lng);
  const radiusMiles = Math.min(parseFloat(radius) || 30, 100);

  const outsideUS = isOutsideUS(targetLat, targetLng);

  if (outsideUS) {
    const openMeteoData = await fetchOpenMeteoGlobal(targetLat, targetLng);
    if (openMeteoData) {
      res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
      return res.status(200).json({
        stations: [{
          id: 'open-meteo',
          name: openMeteoData.stationName,
          lat: targetLat,
          lng: targetLng,
          distanceMiles: 0,
          source: 'open-meteo',
          windSpeed: openMeteoData.windSpeed,
          windDirection: openMeteoData.windDirection,
          windGust: openMeteoData.windGust,
          temperature: openMeteoData.temperature,
          humidity: openMeteoData.humidity,
          pressure: openMeteoData.pressure,
          timestamp: openMeteoData.timestamp,
        }],
        interpolated: {
          windSpeed: openMeteoData.windSpeed,
          windDirection: openMeteoData.windDirection,
          windGust: openMeteoData.windGust,
        },
        model: 'open-meteo-global',
        confidence: 0.7,
        searchedCoords: { lat: targetLat, lng: targetLng },
        stationCount: 1,
        radiusMiles,
        isInternational: true,
      });
    }
    return res.status(200).json({
      stations: [],
      interpolated: null,
      model: 'none',
      confidence: 0,
      searchedCoords: { lat: targetLat, lng: targetLng },
      stationCount: 0,
      radiusMiles,
    });
  }

  const fetchPromises = [];

  // 1. NWS multi-station discovery (15-25 stations, free)
  fetchPromises.push(
    discoverAndFetchMulti(targetLat, targetLng, radiusMiles, 20)
      .catch(err => { console.warn('[RadialMulti] NWS discovery error:', err.message); return { stations: [] }; })
  );

  // 2. WU nearby PWS (up to 10 additional stations)
  const wuApiKey = process.env.WU_API_KEY;
  if (wuApiKey) {
    fetchPromises.push(
      fetchWuMultiStations(targetLat, targetLng, wuApiKey, radiusMiles)
        .catch(err => { console.warn('[RadialMulti] WU error:', err.message); return []; })
    );
  } else {
    fetchPromises.push(Promise.resolve([]));
  }

  // 3. UDOT stations within radius
  const udotKey = process.env.UDOT_API_KEY;
  const udotInRange = RADIAL_STATIONS.filter(s => s.source === 'udot')
    .map(s => ({ ...s, distanceMiles: haversineDistance(targetLat, targetLng, s.lat, s.lng) }))
    .filter(s => s.distanceMiles <= radiusMiles);

  if (udotInRange.length > 0 && udotKey) {
    fetchPromises.push(
      fetchUdotMultiStations(udotInRange, udotKey)
        .catch(err => { console.warn('[RadialMulti] UDOT error:', err.message); return []; })
    );
  } else {
    fetchPromises.push(Promise.resolve([]));
  }

  const [nwsResult, wuStations, udotStations] = await Promise.all(fetchPromises);

  // Merge all stations, deduplicate by proximity (within 0.3 mi)
  const allStations = [...(nwsResult.stations || [])];
  const seenLocations = new Set(allStations.map(s => `${s.lat?.toFixed(3)},${s.lng?.toFixed(3)}`));

  for (const s of wuStations) {
    const key = `${s.lat?.toFixed(3)},${s.lng?.toFixed(3)}`;
    if (!seenLocations.has(key)) {
      seenLocations.add(key);
      allStations.push(s);
    }
  }

  for (const s of udotStations) {
    const key = `${s.lat?.toFixed(3)},${s.lng?.toFixed(3)}`;
    if (!seenLocations.has(key)) {
      seenLocations.add(key);
      allStations.push(s);
    }
  }

  // Sort by distance
  allStations.sort((a, b) => (a.distanceMiles || 999) - (b.distanceMiles || 999));

  // IDW interpolation across all valid stations
  const interpolated = allStations.length > 0 ? idwInterpolateMulti(targetLat, targetLng, allStations) : null;
  const confidence = nwsResult.confidence || calculateMultiConfidence(allStations, radiusMiles);

  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
  return res.status(200).json({
    stations: allStations,
    interpolated,
    model: 'idw_interpolation',
    confidence,
    searchedCoords: { lat: targetLat, lng: targetLng },
    stationCount: allStations.length,
    radiusMiles,
  });
}

/**
 * IDW interpolation across multi-source station array
 */
function idwInterpolateMulti(targetLat, targetLng, stations) {
  const valid = stations.filter(s => s.windSpeed != null && s.distanceMiles != null && s.distanceMiles > 0);
  if (valid.length === 0) {
    const exact = stations.find(s => s.windSpeed != null && (s.distanceMiles || 0) === 0);
    if (exact) return { windSpeed: exact.windSpeed, windDirection: exact.windDirection, windGust: exact.windGust };
    return null;
  }

  let wSum = 0, speedSum = 0, gustSum = 0, sinSum = 0, cosSum = 0, gustCount = 0;

  for (const s of valid) {
    const w = 1 / (s.distanceMiles ** 2);
    wSum += w;
    speedSum += w * s.windSpeed;
    if (s.windGust != null) { gustSum += w * s.windGust; gustCount++; }
    if (s.windDirection != null) {
      const rad = s.windDirection * Math.PI / 180;
      sinSum += w * Math.sin(rad);
      cosSum += w * Math.cos(rad);
    }
  }

  if (wSum === 0) return null;
  const direction = Math.round((Math.atan2(sinSum / wSum, cosSum / wSum) * 180 / Math.PI + 360) % 360);

  return {
    windSpeed: +(speedSum / wSum).toFixed(1),
    windDirection: direction,
    windGust: gustCount > 0 ? +(gustSum / wSum).toFixed(1) : null,
  };
}

function calculateMultiConfidence(stations, radiusMiles) {
  if (stations.length === 0) return 0;
  const countScore = Math.min(stations.length / 15, 1.0);
  const avgDist = stations.reduce((sum, s) => sum + (s.distanceMiles || 0), 0) / stations.length;
  const distScore = Math.max(0, 1 - avgDist / radiusMiles);
  const freshCount = stations.filter(s => {
    if (!s.timestamp) return false;
    const age = Date.now() - new Date(s.timestamp).getTime();
    return age < 30 * 60 * 1000;
  }).length;
  const freshScore = freshCount / stations.length;
  return +((countScore * 0.4 + distScore * 0.3 + freshScore * 0.3) * 100).toFixed(0) / 100;
}

/**
 * Fetch multiple WU PWS stations near a location for multi-station mode
 */
async function fetchWuMultiStations(lat, lng, apiKey, radiusMiles) {
  try {
    const url = `https://api.weather.com/v3/location/near?geocode=${lat},${lng}&product=pws&format=json&apiKey=${apiKey}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return [];

    const data = await response.json();
    const ids = data.location?.stationId || [];
    const distances = data.location?.distanceKm || [];
    const lats = data.location?.latitude || [];
    const lngs = data.location?.longitude || [];

    const candidates = ids.map((id, i) => ({
      id, lat: lats[i], lng: lngs[i], distanceMiles: (distances[i] || 0) * 0.621371,
    })).filter(s => s.distanceMiles <= radiusMiles).slice(0, 10);

    if (candidates.length === 0) return [];

    const obsResults = await Promise.allSettled(
      candidates.map(async (s) => {
        const obsUrl = `https://api.weather.com/v2/pws/observations/current?stationId=${s.id}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
        const resp = await fetch(obsUrl, { signal: AbortSignal.timeout(6000) });
        if (!resp.ok) return null;
        const d = await resp.json();
        const obs = d.observations?.[0];
        if (!obs || (obs.imperial?.windSpeed == null && obs.imperial?.temp == null)) return null;
        return {
          id: s.id,
          name: obs.stationID || s.id,
          lat: obs.lat ?? s.lat,
          lng: obs.lon ?? s.lng,
          distanceMiles: +s.distanceMiles.toFixed(1),
          source: 'wu-pws',
          windSpeed: obs.imperial?.windSpeed ?? null,
          windDirection: obs.winddir ?? null,
          windGust: obs.imperial?.windGust ?? null,
          temperature: obs.imperial?.temp ?? null,
          humidity: obs.humidity ?? null,
          pressure: obs.imperial?.pressure ?? null,
          timestamp: obs.obsTimeUtc || obs.obsTimeLocal,
        };
      })
    );

    return obsResults
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value);
  } catch (err) {
    console.warn('[WU Multi] Error:', err.message);
    return [];
  }
}

/**
 * Fetch UDOT stations for multi-station mode
 */
async function fetchUdotMultiStations(stations, udotKey) {
  try {
    const ids = stations.map(s => s.id);
    const udotResults = await fetchUdotLatest(ids, udotKey);
    return udotResults.map(raw => {
      const obs = raw.OBSERVATIONS || {};
      const meta = stations.find(s => s.id === raw.STID) || {};
      return {
        id: raw.STID,
        name: raw.NAME || meta.name || raw.STID,
        lat: parseFloat(raw.LATITUDE) || meta.lat,
        lng: parseFloat(raw.LONGITUDE) || meta.lng,
        distanceMiles: meta.distanceMiles != null ? +meta.distanceMiles.toFixed(1) : null,
        source: 'udot',
        windSpeed: obs.wind_speed_value_1?.value ?? null,
        windDirection: obs.wind_direction_value_1?.value ?? null,
        windGust: obs.wind_gust_value_1?.value ?? null,
        temperature: obs.air_temp_value_1?.value ?? null,
        humidity: null,
        pressure: null,
        timestamp: obs.date_time || obs.wind_speed_value_1?.date_time,
      };
    }).filter(s => s.windSpeed != null || s.temperature != null);
  } catch (err) {
    console.warn('[UDOT Multi] Error:', err.message);
    return [];
  }
}

/**
 * Fetch nearest Weather Underground PWS stations (NATIONWIDE)
 */
async function fetchWuNearbyStations(lat, lng, apiKey, radiusMiles) {
  try {
    // WU nearby endpoint discovers PWS stations by location
    const url = `https://api.weather.com/v3/location/near?geocode=${lat},${lng}&product=pws&format=json&apiKey=${apiKey}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    
    if (!response.ok) {
      console.warn(`[WU Nearby] API returned ${response.status}`);
      return null;
    }
    
    const data = await response.json();
    const stations = data.location?.stationId || [];
    const distances = data.location?.distanceKm || [];
    
    if (stations.length === 0) return null;
    
    // Find closest station within radius
    for (let i = 0; i < Math.min(stations.length, 5); i++) {
      const distMiles = (distances[i] || 0) * 0.621371;
      if (distMiles > radiusMiles) continue;
      
      const stationId = stations[i];
      
      // Fetch current conditions for this PWS
      const obsUrl = `https://api.weather.com/v2/pws/observations/current?stationId=${stationId}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
      const obsResp = await fetch(obsUrl, { signal: AbortSignal.timeout(6000) });
      
      if (!obsResp.ok) continue;
      
      const obsData = await obsResp.json();
      const obs = obsData.observations?.[0];
      
      if (obs && (obs.imperial?.windSpeed != null || obs.imperial?.temp != null)) {
        return {
          stationId: stationId,
          stationName: obs.stationID || stationId,
          latitude: obs.lat,
          longitude: obs.lon,
          distanceMiles: distMiles,
          source: 'wu-pws',
          windSpeed: obs.imperial?.windSpeed ?? null,
          windDirection: obs.winddir ?? null,
          windGust: obs.imperial?.windGust ?? null,
          temperature: obs.imperial?.temp ?? null,
          humidity: obs.humidity ?? null,
          pressure: obs.imperial?.pressure ?? null,
          timestamp: obs.obsTimeLocal,
        };
      }
    }
    
    return null;
  } catch (err) {
    console.warn('[WU Nearby] Error:', err.message);
    return null;
  }
}

/**
 * Fetch nearest NWS station dynamically (works for ANY US airport)
 * Uses NWS points API to find the nearest observation station
 */
async function fetchNearestNwsStation(lat, lng, radiusMiles) {
  try {
    // First, get the NWS grid point for this location
    const pointsUrl = `https://api.weather.gov/points/${lat.toFixed(4)},${lng.toFixed(4)}`;
    const pointsResp = await fetch(pointsUrl, {
      headers: { 'User-Agent': '(UtahWindApp, support@utahwindapp.com)', Accept: 'application/geo+json' },
      signal: AbortSignal.timeout(8000),
    });
    
    if (!pointsResp.ok) {
      console.warn(`[NWS Points] API returned ${pointsResp.status}`);
      return null;
    }
    
    const pointsData = await pointsResp.json();
    const observationStationsUrl = pointsData.properties?.observationStations;
    
    if (!observationStationsUrl) return null;
    
    // Get list of nearby observation stations
    const stationsResp = await fetch(observationStationsUrl, {
      headers: { 'User-Agent': '(UtahWindApp, support@utahwindapp.com)', Accept: 'application/geo+json' },
      signal: AbortSignal.timeout(8000),
    });
    
    if (!stationsResp.ok) return null;
    
    const stationsData = await stationsResp.json();
    const features = stationsData.features || [];
    
    // Try the closest stations
    for (const feature of features.slice(0, 5)) {
      const stationId = feature.properties?.stationIdentifier;
      const stationName = feature.properties?.name;
      const coords = feature.geometry?.coordinates;
      
      if (!stationId || !coords) continue;
      
      const stationLng = coords[0];
      const stationLat = coords[1];
      const distMiles = haversineDistance(lat, lng, stationLat, stationLng);
      
      if (distMiles > radiusMiles) continue;
      
      // Fetch latest observation
      const obsUrl = `https://api.weather.gov/stations/${stationId}/observations/latest`;
      const obsResp = await fetch(obsUrl, {
        headers: { 'User-Agent': '(UtahWindApp, support@utahwindapp.com)', Accept: 'application/geo+json' },
        signal: AbortSignal.timeout(6000),
      });
      
      if (!obsResp.ok) continue;
      
      const obsData = await obsResp.json();
      const p = obsData.properties;
      
      if (p && (p.windSpeed?.value != null || p.temperature?.value != null)) {
        const KMH_TO_MPH = 0.621371;
        const PA_TO_INHG = 1 / 3386.39;
        
        return {
          stationId: stationId,
          stationName: stationName || stationId,
          latitude: stationLat,
          longitude: stationLng,
          distanceMiles: distMiles,
          source: 'nws',
          windSpeed: p.windSpeed?.value != null ? +(p.windSpeed.value * KMH_TO_MPH).toFixed(1) : null,
          windDirection: p.windDirection?.value ?? null,
          windGust: p.windGust?.value != null ? +(p.windGust.value * KMH_TO_MPH).toFixed(1) : null,
          temperature: p.temperature?.value != null ? +(p.temperature.value * 9/5 + 32).toFixed(1) : null,
          humidity: p.relativeHumidity?.value != null ? +p.relativeHumidity.value.toFixed(1) : null,
          pressure: p.barometricPressure?.value != null ? +(p.barometricPressure.value * PA_TO_INHG).toFixed(2) : null,
          timestamp: p.timestamp,
        };
      }
    }
    
    return null;
  } catch (err) {
    console.warn('[NWS Dynamic] Error:', err.message);
    return null;
  }
}

/**
 * Fetch from our curated station list (UDOT, Ambient, known NWS, WU PWS)
 */
async function fetchFromCuratedStations(stations, udotKey, ambientApiKey, ambientAppKey) {
  const wuApiKey = process.env.WU_API_KEY;
  
  for (const station of stations) {
    try {
      let weatherData = null;
      
      if (station.source === 'nws') {
        const nwsResults = await fetchNwsLatest([station.id]);
        if (nwsResults.length > 0) {
          weatherData = normalizeStationData(nwsResults[0], station);
        }
      } else if (station.source === 'udot' && udotKey) {
        const udotResults = await fetchUdotLatest([station.id], udotKey);
        if (udotResults.length > 0) {
          weatherData = normalizeStationData(udotResults[0], station);
        }
      } else if (station.source === 'ambient' && ambientApiKey && ambientAppKey) {
        const ambientData = await fetchAmbientByMac(station.mac, ambientApiKey, ambientAppKey);
        if (ambientData) {
          weatherData = normalizeAmbientData(ambientData, station);
        }
      } else if (station.source === 'wu-pws' && wuApiKey) {
        // Fetch from Weather Underground PWS
        weatherData = await fetchWuPwsStation(station.id, wuApiKey, station);
      }
      
      if (weatherData && (weatherData.windSpeed != null || weatherData.temperature != null)) {
        return weatherData;
      }
    } catch (err) {
      console.warn(`[Curated] Error fetching ${station.id}:`, err.message);
      continue;
    }
  }
  return null;
}

/**
 * Fetch a single WU PWS station by ID
 */
async function fetchWuPwsStation(stationId, apiKey, stationMeta) {
  try {
    const url = `https://api.weather.com/v2/pws/observations/current?stationId=${stationId}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
    
    if (!response.ok) {
      console.warn(`[WU PWS] ${stationId} returned ${response.status}`);
      return null;
    }
    
    const data = await response.json();
    const obs = data.observations?.[0];
    
    if (!obs) return null;
    
    const speedRatio = stationMeta?.speedRatio || 1.0;
    const rawSpeed = obs.imperial?.windSpeed ?? null;
    const rawGust = obs.imperial?.windGust ?? null;
    
    return {
      stationId: stationId,
      stationName: stationMeta?.name || stationId,
      latitude: obs.lat,
      longitude: obs.lon,
      distanceMiles: stationMeta?.distanceMiles,
      source: 'wu-pws',
      // Apply speed ratio if this station shadows another (e.g., KUTLEHI111 shadows FPS)
      windSpeed: rawSpeed != null ? +(rawSpeed / speedRatio).toFixed(1) : null,
      windDirection: obs.winddir ?? null,
      windGust: rawGust != null ? +(rawGust / speedRatio).toFixed(1) : null,
      temperature: obs.imperial?.temp ?? null,
      humidity: obs.humidity ?? null,
      pressure: obs.imperial?.pressure ?? null,
      timestamp: obs.obsTimeLocal,
      // Shadow mode metadata
      shadowsStation: stationMeta?.shadowsStation || null,
      speedRatioApplied: speedRatio !== 1.0 ? speedRatio : null,
      rawWindSpeed: rawSpeed,
      rawWindGust: rawGust,
    };
  } catch (err) {
    console.warn(`[WU PWS] Error fetching ${stationId}:`, err.message);
    return null;
  }
}

function normalizeStationData(rawStation, stationMeta) {
  const obs = rawStation.OBSERVATIONS || {};
  return {
    stationId: rawStation.STID || stationMeta.id,
    stationName: rawStation.NAME || stationMeta.name,
    latitude: parseFloat(rawStation.LATITUDE) || stationMeta.lat,
    longitude: parseFloat(rawStation.LONGITUDE) || stationMeta.lng,
    distanceMiles: Math.round(stationMeta.distanceMiles * 10) / 10,
    source: stationMeta.source,
    windSpeed: obs.wind_speed_value_1?.value ?? null,
    windDirection: obs.wind_direction_value_1?.value ?? null,
    windGust: obs.wind_gust_value_1?.value ?? null,
    temperature: obs.air_temp_value_1?.value ?? null,
    humidity: obs.relative_humidity_value_1?.value ?? null,
    pressure: obs.altimeter_value_1?.value ?? obs.sea_level_pressure_value_1?.value ?? null,
    timestamp: obs.date_time || obs.wind_speed_value_1?.date_time || new Date().toISOString(),
    dataSource: `${stationMeta.source.toUpperCase()} — ${stationMeta.name}`,
  };
}

async function fetchAmbientByMac(mac, apiKey, appKey) {
  try {
    const params = new URLSearchParams({ apiKey, applicationKey: appKey, limit: '1' });
    const url = `https://api.ambientweather.net/v1/devices/${mac}?${params}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data) && data.length > 0 ? data[0] : null;
  } catch {
    return null;
  }
}

function normalizeAmbientData(ambientObs, stationMeta) {
  return {
    stationId: stationMeta.mac || stationMeta.id,
    stationName: stationMeta.name,
    latitude: stationMeta.lat,
    longitude: stationMeta.lng,
    distanceMiles: Math.round(stationMeta.distanceMiles * 10) / 10,
    source: 'ambient',
    windSpeed: ambientObs.windspeedmph ?? null,
    windDirection: ambientObs.winddir ?? null,
    windGust: ambientObs.windgustmph ?? null,
    temperature: ambientObs.tempf ?? null,
    humidity: ambientObs.humidity ?? null,
    pressure: ambientObs.baromrelin ?? null,
    timestamp: ambientObs.dateutc ? new Date(ambientObs.dateutc).toISOString() : new Date().toISOString(),
    dataSource: `Ambient Weather — ${stationMeta.name}`,
  };
}

// Coordinates for MesoWest/Synoptic stations so Open-Meteo can substitute when token is unavailable
const STATION_COORDS = {
  FPS:   { lat: 40.452, lng: -111.890, name: 'Flight Park South',     elev: '5202' },
  CSC:   { lat: 40.400, lng: -111.620, name: 'Cascade Peak',          elev: '10875' },
  TIMU1: { lat: 40.390, lng: -111.640, name: 'Timpanogos Divide',     elev: '8170' },
  QLN:   { lat: 40.338, lng: -111.696, name: 'Lindon',                elev: '4738' },
  UTOLY: { lat: 40.330, lng: -111.890, name: 'Lake Shore / Zig Zag',  elev: '4489' },
  UID28: { lat: 40.350, lng: -111.900, name: 'Saratoga Springs',      elev: '4500' },
  QSF:   { lat: 40.050, lng: -111.550, name: 'Spanish Fork Canyon',   elev: '4550' },
  UTALP: { lat: 40.453, lng: -111.758, name: 'Point of the Mountain', elev: '4796' },
  SND:   { lat: 40.576, lng: -111.652, name: 'Snowbird',              elev: '9640' },
  SKY:   { lat: 40.607, lng: -111.657, name: 'Solitude / Brighton',   elev: '8740' },
  BERU1: { lat: 41.920, lng: -111.420, name: 'Bear Lake',             elev: '5930' },
  MDAU1: { lat: 40.475, lng: -111.498, name: 'Midway',                elev: '5580' },
  EPMU1: { lat: 41.382, lng: -111.930, name: 'East Promontory',       elev: '4210' },
  GSLM:  { lat: 40.770, lng: -112.180, name: 'Great Salt Lake Marina',elev: '4200' },
};

async function fetchOpenMeteoForStations(stationIds) {
  const results = [];
  const toFetch = stationIds.filter(id => STATION_COORDS[id]);
  if (toFetch.length === 0) return results;

  const fetches = toFetch.map(async (stid) => {
    const { lat, lng, name, elev } = STATION_COORDS[stid];
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
        '&current=temperature_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,relative_humidity_2m,surface_pressure' +
        '&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto';
      const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!resp.ok) return null;
      const data = await resp.json();
      const c = data.current;
      if (!c) return null;
      return {
        STID: stid,
        NAME: `${name} (Model)`,
        LATITUDE: String(lat),
        LONGITUDE: String(lng),
        ELEVATION: elev,
        STATUS: 'ACTIVE',
        OBSERVATIONS: {
          date_time: c.time,
          wind_speed_value_1: { value: c.wind_speed_10m ?? null, date_time: c.time },
          wind_direction_value_1: { value: c.wind_direction_10m ?? null, date_time: c.time },
          wind_gust_value_1: { value: c.wind_gusts_10m ?? null, date_time: c.time },
          air_temp_value_1: { value: c.temperature_2m ?? null, date_time: c.time },
          relative_humidity_value_1: { value: c.relative_humidity_2m ?? null, date_time: c.time },
          altimeter_value_1: { value: c.surface_pressure ? +(c.surface_pressure / 33.8639).toFixed(2) : null, date_time: c.time },
          sea_level_pressure_value_1: { value: null, date_time: c.time },
        },
        _source: 'open-meteo',
      };
    } catch (err) {
      console.warn(`[OpenMeteo fallback] ${stid}:`, err.message);
      return null;
    }
  });

  const settled = await Promise.allSettled(fetches);
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value) results.push(r.value);
  }
  return results;
}

const ALLOWED_STATIONS = new Set([
  'KSLC','KPVU','KHCR','KOGD','KLGU','KHIF','KVEL','KPUC','KSGU','KPGA','KCDC',
  'KFGR','KBMC','BERU1','FPS','QSF','UTALP','UTOLY','CSC','UID28','TIMU1','SND','MDAU1',
  'UTPCY','UTCOP','UTDAN','DSTU1','RVZU1','CCPUT','UWCU1','SKY','UTESU','UTMPK',
  'UR328','BLPU1','OGP',
  'QLN','GSLM','EPMU1','UTHTP','COOPOGNU1','PC496',
  'UTDCD','UTLPC','UTCHL',
  'UTORM','UTPCR','UT7','UTPRB','UTRVT','UTLAK',
  'UTHEB','UTSLD',
  'UTLMP','UTRKY','UTSCI',
  'UTANT','UTFRW',
  'UTGRC','UTLTS',
  'UTPVD','UTHUN',
  'UTPOW','UTMON',
  'KEVW','KFIR','UT1',
]);

async function handleSynopticLatest(res, stids) {
  if (!stids) {
    return res.status(400).json({ error: 'stids parameter required' });
  }
  const requested = stids.split(',').map(s => s.trim());
  const filtered = requested.filter(s => ALLOWED_STATIONS.has(s));
  if (filtered.length === 0) {
    return res.status(400).json({ error: 'No valid station IDs provided' });
  }

  const { airport, other } = splitStations(filtered);
  const udotIds = other.filter(id => isUdotStation(id));
  const synopticIds = other.filter(id => !isUdotStation(id));

  const fetches = [];
  const sourceLabels = [];
  const errors = {};

  if (airport.length > 0) {
    fetches.push(fetchNwsLatest(airport).catch(err => { errors.nws = err.message; return []; }));
    sourceLabels.push('nws');
  }

  const udotKey = process.env.UDOT_API_KEY;
  if (udotIds.length > 0 && udotKey) {
    fetches.push(fetchUdotLatest(udotIds, udotKey).catch(err => { errors.udot = err.message; return []; }));
    sourceLabels.push('udot');
  } else if (udotIds.length > 0) {
    errors.udot = 'UDOT_API_KEY not configured';
  }

  const token = process.env.SYNOPTIC_TOKEN;
  let synopticFallbackIds = [];
  if (synopticIds.length > 0 || (udotIds.length > 0 && !udotKey)) {
    synopticFallbackIds = udotKey ? synopticIds : [...synopticIds, ...udotIds];
    if (token && synopticFallbackIds.length > 0) {
      fetches.push(
        fetchSynopticDirect(synopticFallbackIds.join(','), token).catch(err => { errors.synoptic = err.message; return []; })
      );
      sourceLabels.push('synoptic');
    } else if (!token && synopticFallbackIds.length > 0) {
      errors.synoptic = 'SYNOPTIC_TOKEN not configured — using Open-Meteo fallback';
    }
  }

  const results = await Promise.all(fetches);
  const allStations = results.flat();

  // Open-Meteo fallback for ANY station missing data (regardless of Synoptic token)
  {
    const returnedIds = new Set(allStations.map(s => s.STID));
    const missingIds = filtered.filter(id => !returnedIds.has(id) && !id.startsWith('K'));
    if (missingIds.length > 0) {
      const omResults = await fetchOpenMeteoForStations(missingIds);
      if (omResults.length > 0) {
        allStations.push(...omResults);
      }
    }
  }

  if (Object.keys(errors).length > 0 || allStations.length < filtered.length / 2) {
    console.warn(`[Synoptic Latest] requested=${filtered.length} returned=${allStations.length} airport=${airport.length} udot=${udotIds.length} synoptic=${synopticIds.length} errors=${JSON.stringify(errors)} hasToken=${!!token} hasUdotKey=${!!udotKey}`);
  }

  const data = {
    SUMMARY: {
      RESPONSE_CODE: 1,
      RESPONSE_MESSAGE: 'OK',
      NUMBER_OF_OBJECTS: allStations.length,
      _requested: filtered.length,
      _sources: allStations.reduce((acc, s) => {
        const src = s._source || 'synoptic';
        acc[src] = (acc[src] || 0) + 1;
        return acc;
      }, {}),
      _errors: Object.keys(errors).length > 0 ? errors : undefined,
    },
    STATION: allStations,
  };

  res.setHeader('Cache-Control', 's-maxage=5, stale-while-revalidate=15');
  return res.status(200).json(data);
}

async function fetchSynopticDirect(stidsStr, token) {
  const params = new URLSearchParams({
    token,
    stid: stidsStr,
    vars: 'air_temp,relative_humidity,wind_speed,wind_direction,wind_gust,altimeter,sea_level_pressure',
    units: 'english',
  });
  const url = `https://api.synopticdata.com/v2/stations/latest?${params}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    console.warn(`[Synoptic] returned ${response.status} — falling back`);
    return [];
  }
  const data = await response.json();
  return (data.STATION || []).map(s => ({ ...s, _source: 'synoptic' }));
}

async function handleSynopticRadial(res, query) {
  const { lat, lng, radius } = query;
  if (!lat || !lng) {
    return res.status(400).json({ error: 'lat and lng parameters required' });
  }
  const radiusMiles = Math.min(parseFloat(radius) || 50, 150);
  const token = process.env.SYNOPTIC_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'Synoptic API token not configured' });
  }

  const params = new URLSearchParams({
    token,
    radius: `${lat},${lng},${radiusMiles}`,
    vars: 'air_temp,wind_speed,wind_direction,wind_gust,altimeter,sea_level_pressure',
    units: 'english',
    limit: '15',
  });
  const url = `https://api.synopticdata.com/v2/stations/latest?${params}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    console.warn(`[Synoptic Radial] returned ${response.status}`);
    return res.status(response.status).json({ error: `Synoptic API returned ${response.status}` });
  }
  const data = await response.json();
  const stations = (data.STATION || []).map(s => ({ ...s, _source: 'synoptic-radial' }));

  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=30');
  return res.status(200).json({
    SUMMARY: {
      RESPONSE_CODE: 1,
      RESPONSE_MESSAGE: 'OK',
      NUMBER_OF_OBJECTS: stations.length,
    },
    STATION: stations,
  });
}

async function handleSynopticHistory(res, stids, hours = '3') {
  if (!stids) {
    return res.status(400).json({ error: 'stids parameter required' });
  }
  const requested = stids.split(',').map(s => s.trim());
  const filtered = requested.filter(s => ALLOWED_STATIONS.has(s));
  if (filtered.length === 0) {
    return res.status(400).json({ error: 'No valid station IDs provided' });
  }
  hours = String(Math.min(parseInt(hours) || 3, 24));
  const numHours = parseInt(hours);

  const { airport, other } = splitStations(filtered);

  const fetches = [];

  if (airport.length > 0) {
    fetches.push(fetchNwsHistory(airport, numHours).catch(() => []));
  }

  if (other.length > 0) {
    const token = process.env.SYNOPTIC_TOKEN;
    if (token) {
      fetches.push(fetchSynopticHistoryDirect(other.join(','), token, numHours).catch(() => []));
    }
  }

  const results = await Promise.all(fetches);
  const allStations = results.flat();

  const data = {
    SUMMARY: {
      RESPONSE_CODE: 1,
      RESPONSE_MESSAGE: 'OK',
      NUMBER_OF_OBJECTS: allStations.length,
    },
    STATION: allStations,
  };

  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
  return res.status(200).json(data);
}

async function fetchSynopticHistoryDirect(stidsStr, token, hours) {
  const end = new Date();
  const start = new Date(end.getTime() - hours * 3600_000);
  const fmt = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);

  const params = new URLSearchParams({
    token,
    stid: stidsStr,
    start: fmt(start),
    end: fmt(end),
    vars: 'wind_speed,wind_direction,wind_gust,air_temp',
    units: 'english',
  });
  const url = `https://api.synopticdata.com/v2/stations/timeseries?${params}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    console.warn(`[Synoptic History] returned ${response.status}`);
    return [];
  }
  const data = await response.json();
  return data.STATION || [];
}

// ─── Weather Underground PWS Network ─────────────────────────────

function getWuApiKey() {
  return process.env.WU_API_KEY;
}

async function handleWuNearby(res, query) {
  const apiKey = getWuApiKey();
  if (!apiKey) { res.setHeader('Cache-Control', 's-maxage=300'); return res.status(503).json({ error: 'WU_API_KEY not configured', retry: false }); }

  const { lat, lon } = query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon parameters required' });

  const url = `https://api.weather.com/v3/location/near?geocode=${lat},${lon}&product=pws&format=json&apiKey=${apiKey}`;
  const response = await fetch(url);
  if (!response.ok) return res.status(response.status).json({ error: `WU API returned ${response.status}` });

  const data = await response.json();
  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=7200');
  return res.status(200).json(data);
}

async function handleWuPwsCurrent(res, query) {
  const apiKey = getWuApiKey();
  if (!apiKey) { res.setHeader('Cache-Control', 's-maxage=300'); return res.status(503).json({ error: 'WU_API_KEY not configured', retry: false }); }

  const stationIds = (query.stationIds || '').split(',').map(s => s.trim()).filter(Boolean);
  if (stationIds.length === 0) return res.status(400).json({ error: 'stationIds parameter required' });
  if (stationIds.length > 10) return res.status(400).json({ error: 'Max 10 stations per request' });

  const results = await Promise.allSettled(
    stationIds.map(async (id) => {
      const url = `https://api.weather.com/v2/pws/observations/current?stationId=${id}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
      const r = await fetch(url);
      if (!r.ok) return { stationId: id, error: r.status };
      const d = await r.json();
      return d.observations?.[0] || { stationId: id, error: 'no_data' };
    })
  );

  const observations = results.map(r => r.status === 'fulfilled' ? r.value : { error: 'fetch_failed' });
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  return res.status(200).json({ observations });
}

async function handleWuPwsDate(res, query) {
  const apiKey = getWuApiKey();
  if (!apiKey) { res.setHeader('Cache-Control', 's-maxage=300'); return res.status(503).json({ error: 'WU_API_KEY not configured', retry: false }); }

  const { stationId, date } = query;
  if (!stationId) return res.status(400).json({ error: 'stationId parameter required' });
  if (!date || !/^\d{8}$/.test(date)) return res.status(400).json({ error: 'date parameter required (YYYYMMDD)' });

  const url = `https://api.weather.com/v2/pws/history/all?stationId=${stationId}&format=json&units=e&date=${date}&numericPrecision=decimal&apiKey=${apiKey}`;
  const response = await fetch(url);
  if (!response.ok) return res.status(response.status).json({ error: `WU API returned ${response.status}` });

  const data = await response.json();
  res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=172800');
  return res.status(200).json(data);
}

async function handleWuPwsHistory(res, query) {
  const apiKey = getWuApiKey();
  if (!apiKey) { res.setHeader('Cache-Control', 's-maxage=300'); return res.status(503).json({ error: 'WU_API_KEY not configured', retry: false }); }

  const { stationId } = query;
  if (!stationId) return res.status(400).json({ error: 'stationId parameter required' });

  const url = `https://api.weather.com/v2/pws/observations/all/1day?stationId=${stationId}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
  const response = await fetch(url);
  if (!response.ok) return res.status(response.status).json({ error: `WU API returned ${response.status}` });

  const data = await response.json();
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  return res.status(200).json(data);
}

/**
 * Dense PWS discovery — discovers ALL WU stations in a bounding box,
 * then batch-fetches current observations for each.
 * Used for the fluid wind field visualization.
 */
async function handleWuPwsDense(res, query) {
  const apiKey = getWuApiKey();
  if (!apiKey) { res.setHeader('Cache-Control', 's-maxage=300'); return res.status(503).json({ error: 'WU_API_KEY not configured', retry: false }); }

  const { lat, lon, radius } = query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon parameters required' });
  const radiusKm = parseFloat(radius) || 40;

  const nearbyUrl = `https://api.weather.com/v3/location/near?geocode=${lat},${lon}&product=pws&format=json&apiKey=${apiKey}`;
  const nearbyRes = await fetch(nearbyUrl, { signal: AbortSignal.timeout(10000) });
  if (!nearbyRes.ok) return res.status(nearbyRes.status).json({ error: `WU nearby API returned ${nearbyRes.status}` });

  const nearby = await nearbyRes.json();
  const ids = nearby?.location?.stationId || [];
  const lats = nearby?.location?.latitude || [];
  const lons = nearby?.location?.longitude || [];
  const dists = nearby?.location?.distanceKm || [];

  const candidates = ids.map((id, i) => ({
    id, lat: lats[i], lon: lons[i], distanceKm: dists[i],
  })).filter(s => s.distanceKm <= radiusKm);

  const MAX_STATIONS = 50;
  const selected = candidates.slice(0, MAX_STATIONS);

  const BATCH = 10;
  const observations = [];
  for (let i = 0; i < selected.length; i += BATCH) {
    const batch = selected.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map(async (s) => {
        const url = `https://api.weather.com/v2/pws/observations/current?stationId=${s.id}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
        const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) return null;
        const d = await r.json();
        const obs = d.observations?.[0];
        if (!obs) return null;
        return {
          id: s.id,
          lat: obs.lat ?? s.lat,
          lon: obs.lon ?? s.lon,
          distanceKm: s.distanceKm,
          windSpeed: obs.imperial?.windSpeed ?? null,
          windGust: obs.imperial?.windGust ?? null,
          windDir: obs.winddir ?? null,
          temp: obs.imperial?.temp ?? null,
          humidity: obs.humidity ?? null,
          pressure: obs.imperial?.pressure ?? null,
          obsTime: obs.obsTimeUtc,
          stationId: obs.stationID,
        };
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) observations.push(r.value);
    }
  }

  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  return res.status(200).json({
    stationCount: observations.length,
    discoveredCount: candidates.length,
    center: { lat: parseFloat(lat), lon: parseFloat(lon) },
    radiusKm,
    observations,
  });
}

/**
 * STATIONS DENSE — All free-source meters in viewport (NWS + UDOT + WU PWS).
 *
 * Like the competitor map: red dots for every reporting station within
 * the radius, no API key required for NWS/UDOT, WU PWS supplementary.
 *
 * Query: ?source=stations-dense&lat=X&lon=Y&radius=KM&networks=nws,udot,wu
 *
 * Returns:
 *   {
 *     stationCount, discoveredCount,
 *     observations: [{ id, lat, lon, source, windSpeed, windDir, windGust,
 *                      temp, humidity, pressure, obsTime, stationId }]
 *   }
 */
async function handleStationsDense(res, query) {
  const { lat, lon, radius, networks } = query;
  if (!lat || !lon) {
    return res.status(400).json({ error: 'lat and lon parameters required' });
  }

  const targetLat = parseFloat(lat);
  const targetLng = parseFloat(lon);
  const radiusKm = Math.min(parseFloat(radius) || 50, 250);
  const radiusMiles = radiusKm * 0.621371;
  const enabledNetworks = new Set(
    (networks || 'nws,udot,wu,openmeteo').split(',').map(s => s.trim().toLowerCase())
  );

  const observations = [];
  let discoveredCount = 0;

  // ── NWS: multi-grid station discovery near point ──
  const nwsPromise = enabledNetworks.has('nws')
    ? fetchNwsDenseStations(targetLat, targetLng, radiusMiles)
    : Promise.resolve([]);

  // ── UDOT: filter all-stations feed by distance ──
  const udotPromise = enabledNetworks.has('udot')
    ? fetchUdotDenseStations(targetLat, targetLng, radiusMiles)
    : Promise.resolve([]);

  // ── WU PWS: only if key present and network requested ──
  const wuApiKey = process.env.WU_API_KEY;
  const wuPromise = (enabledNetworks.has('wu') && wuApiKey)
    ? fetchWuDenseStations(targetLat, targetLng, wuApiKey, radiusKm)
    : Promise.resolve([]);

  // ── Open-Meteo: free global weather stations (no key required) ──
  const omPromise = enabledNetworks.has('openmeteo')
    ? fetchOpenMeteoDenseStations(targetLat, targetLng, radiusKm)
    : Promise.resolve([]);

  const [nws, udot, wu, om] = await Promise.all([nwsPromise, udotPromise, wuPromise, omPromise]);

  // Deduplicate by proximity (stations <0.5km apart from different sources)
  const deduped = deduplicateStations([...nws, ...udot, ...wu, ...om]);
  observations.push(...deduped);
  discoveredCount = nws.length + udot.length + wu.length + om.length;

  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  return res.status(200).json({
    stationCount: observations.length,
    discoveredCount,
    bySource: {
      nws: nws.length,
      udot: udot.length,
      wu: wu.length,
      openmeteo: om.length,
    },
    center: { lat: targetLat, lon: targetLng },
    radiusKm,
    observations,
  });
}

/**
 * NWS — Discover stations near point, fetch latest observations in parallel.
 * Filters by radius and station list size to keep payload reasonable.
 */
async function fetchNwsDenseStations(lat, lng, radiusMiles) {
  try {
    const { discoverStations } = await import('./lib/nwsDiscovery.js');

    // Two-pronged approach for maximum station coverage:
    // 1. Multi-grid-point discovery (catches adjacent NWS grids)
    // 2. State-level station list filtered by distance
    const offsets = [
      [0, 0],
      [0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2],
      [0.2, 0.2], [-0.2, 0.2], [0.2, -0.2], [-0.2, -0.2],
    ];

    const gridDiscovery = Promise.allSettled(
      offsets.map(([dLat, dLng]) => discoverStations(lat + dLat, lng + dLng))
    );

    // State-level: fetch ALL NWS stations in the state, filter by radius.
    // This catches stations the grid-point API misses (CWOP, COOP, etc.)
    const stateStations = fetchNwsStateStations(lat, lng).catch(() => []);

    const [gridResults, stateResults] = await Promise.all([gridDiscovery, stateStations]);

    const seen = new Set();
    const merged = [];
    for (const r of gridResults) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      for (const s of r.value) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        merged.push(s);
      }
    }
    for (const s of stateResults) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      merged.push(s);
    }

    const inRange = merged
      .map(s => ({ ...s, distanceMiles: haversineDistance(lat, lng, s.lat, s.lng) }))
      .filter(s => s.distanceMiles <= radiusMiles)
      .sort((a, b) => a.distanceMiles - b.distanceMiles)
      .slice(0, 80);

    const BATCH = 20;
    const allObs = [];
    for (let i = 0; i < inRange.length; i += BATCH) {
      const batch = inRange.slice(i, i + BATCH);
      const results = await Promise.allSettled(
        batch.map(async (s) => {
          const obs = await fetchNwsStationObservation(s.id);
          if (!obs) return null;
          return {
            id: s.id,
            stationId: s.id,
            name: s.name,
            stationName: s.name,
            lat: s.lat,
            lon: s.lng,
            source: 'nws',
            windSpeed: obs.windSpeed,
            windDir: obs.windDirection,
            windGust: obs.windGust,
            temp: obs.temperature,
            humidity: obs.humidity,
            pressure: obs.pressure,
            obsTime: obs.timestamp,
            distanceKm: s.distanceMiles * 1.609344,
            elevation: s.elevation,
          };
        })
      );
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) allObs.push(r.value);
      }
    }

    return allObs;
  } catch (err) {
    console.warn('[StationsDense] NWS error:', err.message);
    return [];
  }
}

/**
 * Fetch ALL NWS observing stations in the state containing the target point.
 * Uses the NWS /stations endpoint with state filter. This catches CWOP,
 * COOP, RAWS, and other station types that grid-point discovery misses.
 */
async function fetchNwsStateStations(lat, lng) {
  // Rough state lookup for the western US (covers our service area)
  let state = 'UT';
  if (lat > 42) state = lng < -111 ? 'ID' : 'WY';
  else if (lat < 37) state = lng < -112 ? 'NV' : 'AZ';
  else if (lng < -114) state = 'NV';
  else if (lng > -109) state = 'CO';

  const url = `https://api.weather.gov/stations?state=${state}&limit=500`;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': '(UtahWindApp, support@utahwindapp.com)', Accept: 'application/geo+json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return [];
    const data = await r.json();
    const features = data.features || [];

    return features.map(f => {
      const props = f.properties || {};
      const coords = f.geometry?.coordinates;
      if (!coords || !props.stationIdentifier) return null;
      return {
        id: props.stationIdentifier,
        name: props.name || props.stationIdentifier,
        lat: coords[1],
        lng: coords[0],
        elevation: props.elevation?.value != null
          ? Math.round(props.elevation.value * 3.28084) : null,
      };
    }).filter(Boolean);
  } catch {
    return [];
  }
}

async function fetchNwsStationObservation(stationId) {
  try {
    const url = `https://api.weather.gov/stations/${stationId}/observations/latest`;
    const r = await fetch(url, {
      headers: {
        'User-Agent': '(UtahWindApp, support@utahwindapp.com)',
        Accept: 'application/geo+json',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const p = d.properties;
    if (!p) return null;

    const KMH_TO_MPH = 0.621371;
    const windSpeed = p.windSpeed?.value != null
      ? +(p.windSpeed.value * KMH_TO_MPH).toFixed(1) : null;
    const windGust = p.windGust?.value != null
      ? +(p.windGust.value * KMH_TO_MPH).toFixed(1) : null;
    const temp = p.temperature?.value != null
      ? +(p.temperature.value * 9 / 5 + 32).toFixed(1) : null;

    if (windSpeed == null && temp == null) return null;

    return {
      windSpeed,
      windDirection: p.windDirection?.value ?? null,
      windGust,
      temperature: temp,
      humidity: p.relativeHumidity?.value != null ? +p.relativeHumidity.value.toFixed(1) : null,
      pressure: p.barometricPressure?.value != null
        ? +(p.barometricPressure.value / 3386.39).toFixed(2) : null,
      timestamp: p.timestamp,
    };
  } catch {
    return null;
  }
}

/**
 * UDOT — Fetch all RWIS stations from the cached feed, filter by distance.
 * No API key required if UDOT_API_KEY is set; otherwise skipped.
 */
async function fetchUdotDenseStations(lat, lng, radiusMiles) {
  try {
    // UDOT RWIS has a public JSON feed that works without an API key
    const apiKey = process.env.UDOT_API_KEY;
    const url = apiKey
      ? `https://www.udottraffic.utah.gov/api/v2/get/weatherstations?key=${apiKey}&format=json`
      : `https://www.udottraffic.utah.gov/api/v2/get/weatherstations?format=json`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return [];
    const all = await r.json();
    if (!Array.isArray(all)) return [];

    const COMPASS = {
      N: 0, NNE: 22.5, NE: 45, ENE: 67.5,
      E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
      S: 180, SSW: 202.5, SW: 225, WSW: 247.5,
      W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
    };

    const out = [];
    for (const s of all) {
      const sLat = parseFloat(s.Latitude);
      const sLng = parseFloat(s.Longitude);
      if (!isFinite(sLat) || !isFinite(sLng)) continue;
      const dist = haversineDistance(lat, lng, sLat, sLng);
      if (dist > radiusMiles) continue;

      const windSpeed = s.WindSpeedAvg ? parseFloat(s.WindSpeedAvg) : null;
      const windGust = s.WindSpeedGust ? parseFloat(s.WindSpeedGust) : null;
      const windDir = COMPASS[s.WindDirection] ?? null;
      const temp = s.AirTemperature ? parseFloat(s.AirTemperature) : null;

      if (windSpeed == null && temp == null) continue;

      out.push({
        id: `UDOT_${s.Id || s.StationName}`,
        stationId: String(s.Id || s.StationName),
        name: s.StationName || 'UDOT RWIS',
        lat: sLat,
        lon: sLng,
        source: 'udot',
        windSpeed,
        windDir,
        windGust,
        temp,
        humidity: s.RelativeHumidity ? parseFloat(s.RelativeHumidity) : null,
        pressure: null,
        obsTime: s.LastUpdated ? new Date(s.LastUpdated * 1000).toISOString() : null,
        distanceKm: dist * 1.609344,
      });
    }
    return out;
  } catch (err) {
    console.warn('[StationsDense] UDOT error:', err.message);
    return [];
  }
}

/**
 * WU PWS — Reuse the existing dense flow when an API key is configured.
 */
async function fetchWuDenseStations(lat, lng, apiKey, radiusKm) {
  try {
    const nearbyUrl = `https://api.weather.com/v3/location/near?geocode=${lat},${lng}&product=pws&format=json&apiKey=${apiKey}`;
    const r = await fetch(nearbyUrl, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const nearby = await r.json();
    const ids = nearby?.location?.stationId || [];
    const lats = nearby?.location?.latitude || [];
    const lons = nearby?.location?.longitude || [];
    const dists = nearby?.location?.distanceKm || [];

    const candidates = ids.map((id, i) => ({
      id, lat: lats[i], lon: lons[i], distanceKm: dists[i],
    })).filter(s => s.distanceKm <= radiusKm).slice(0, 120);

    const BATCH = 15;
    const obs = [];
    for (let i = 0; i < candidates.length; i += BATCH) {
      const batch = candidates.slice(i, i + BATCH);
      const results = await Promise.allSettled(
        batch.map(async (s) => {
          const url = `https://api.weather.com/v2/pws/observations/current?stationId=${s.id}&format=json&units=e&numericPrecision=decimal&apiKey=${apiKey}`;
          const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
          if (!resp.ok) return null;
          const d = await resp.json();
          const o = d.observations?.[0];
          if (!o) return null;
          return {
            id: s.id,
            stationId: o.stationID,
            name: o.neighborhood || s.id,
            stationName: o.neighborhood || o.stationID || s.id,
            lat: o.lat ?? s.lat,
            lon: o.lon ?? s.lon,
            source: 'wu-pws',
            windSpeed: o.imperial?.windSpeed ?? null,
            windDir: o.winddir ?? null,
            windGust: o.imperial?.windGust ?? null,
            temp: o.imperial?.temp ?? null,
            humidity: o.humidity ?? null,
            pressure: o.imperial?.pressure ?? null,
            obsTime: o.obsTimeUtc,
            distanceKm: s.distanceKm,
            elevation: o.imperial?.elev ?? null,
          };
        })
      );
      for (const r2 of results) {
        if (r2.status === 'fulfilled' && r2.value) obs.push(r2.value);
      }
    }
    return obs;
  } catch (err) {
    console.warn('[StationsDense] WU error:', err.message);
    return [];
  }
}

/**
 * Open-Meteo — Free global weather API, no key required.
 * Uses their "current weather" endpoint with a grid of points
 * around the target to synthesize station-like observations.
 * Also queries their weather station database for nearby stations.
 */
// Simple water body bounding boxes — skip grid points that fall on lakes
const WATER_BODIES = [
  { name: 'Utah Lake',    minLat: 40.08, maxLat: 40.35, minLng: -111.88, maxLng: -111.68 },
  { name: 'Great Salt Lake', minLat: 40.70, maxLat: 41.70, minLng: -112.80, maxLng: -112.00 },
  { name: 'Lake Powell',  minLat: 36.90, maxLat: 37.45, minLng: -111.60, maxLng: -110.40 },
  { name: 'Deer Creek',   minLat: 40.39, maxLat: 40.43, minLng: -111.54, maxLng: -111.49 },
  { name: 'Jordanelle',   minLat: 40.58, maxLat: 40.63, minLng: -111.44, maxLng: -111.39 },
];
function isOnWater(lat, lng) {
  return WATER_BODIES.some(w =>
    lat >= w.minLat && lat <= w.maxLat && lng >= w.minLng && lng <= w.maxLng
  );
}

async function fetchOpenMeteoDenseStations(lat, lng, radiusKm) {
  try {
    const step = 0.08;
    const gridSize = Math.min(Math.ceil(radiusKm / 10), 4);
    const points = [];
    for (let dLat = -gridSize; dLat <= gridSize; dLat++) {
      for (let dLng = -gridSize; dLng <= gridSize; dLng++) {
        const pLat = lat + dLat * step;
        const pLng = lng + dLng * step;
        if (isOnWater(pLat, pLng)) continue;
        const dist = haversineDistance(lat, lng, pLat, pLng) * 1.609344;
        if (dist <= radiusKm) {
          points.push({ lat: pLat, lng: pLng, dist });
        }
      }
    }

    if (points.length === 0) return [];

    const lats = points.map(p => p.lat.toFixed(4)).join(',');
    const lngs = points.map(p => p.lng.toFixed(4)).join(',');

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lngs}&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m,surface_pressure&wind_speed_unit=mph&temperature_unit=fahrenheit`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return [];
    const data = await r.json();

    const results = [];
    const items = Array.isArray(data) ? data : [data];
    for (let i = 0; i < items.length && i < points.length; i++) {
      const d = items[i];
      const c = d?.current;
      if (!c) continue;
      const speed = c.wind_speed_10m ?? null;
      const dir = c.wind_direction_10m ?? null;
      if (speed == null) continue;

      results.push({
        id: `OM_${points[i].lat.toFixed(3)}_${points[i].lng.toFixed(3)}`,
        stationId: `open-meteo-${i}`,
        name: `Open-Meteo Grid ${i + 1}`,
        stationName: `Open-Meteo ${points[i].lat.toFixed(2)}, ${points[i].lng.toFixed(2)}`,
        lat: points[i].lat,
        lon: points[i].lng,
        source: 'open-meteo',
        windSpeed: speed,
        windDir: dir,
        windGust: c.wind_gusts_10m ?? null,
        temp: c.temperature_2m ?? null,
        humidity: c.relative_humidity_2m ?? null,
        pressure: c.surface_pressure != null
          ? +(c.surface_pressure * 0.02953).toFixed(2) : null,
        obsTime: c.time ? new Date(c.time).toISOString() : new Date().toISOString(),
        distanceKm: points[i].dist,
      });
    }
    return results;
  } catch (err) {
    console.warn('[StationsDense] Open-Meteo error:', err.message);
    return [];
  }
}

/**
 * Deduplicate stations from multiple sources that are within 0.5km of each
 * other. Prefers real station readings (NWS/WU/UDOT) over grid-based (Open-Meteo).
 */
function deduplicateStations(stations) {
  const SOURCE_PRIORITY = { nws: 4, udot: 3, 'wu-pws': 2, 'open-meteo': 1 };
  const sorted = [...stations].sort(
    (a, b) => (SOURCE_PRIORITY[b.source] || 0) - (SOURCE_PRIORITY[a.source] || 0)
  );
  const kept = [];
  for (const s of sorted) {
    const tooClose = kept.some(k =>
      haversineDistance(s.lat, s.lon, k.lat, k.lon) < 0.31 // <0.5km
    );
    if (!tooClose) kept.push(s);
  }
  return kept;
}
