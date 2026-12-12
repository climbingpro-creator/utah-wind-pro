/**
 * UDOT traffic-camera catalog.
 * The key stays on the server. Each view URL is a UDOT snapshot page
 * that returns the current image. This list is not a video stream.
 */

const UDOT_URL = 'https://www.udottraffic.utah.gov/api/v2/get/cameras';
const CAMERA_URL = /^https:\/\/www\.udottraffic\.utah\.gov\/map\/Cctv\/\d+$/;

let cached;
let inFlight;

export function normalizeUdotCamera(row) {
  if (!row) return null;
  const lat = Number(row.Latitude);
  const lon = Number(row.Longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < 36.9 || lat > 42.1 || lon < -114.2 || lon > -108.9) return null;
  const views = [];
  for (const view of row.Views || []) {
    if (String(view?.Status || '').toLowerCase() !== 'enabled') continue;
    if (!CAMERA_URL.test(view?.Url || '')) continue;
    views.push({
      id: String(view.Id),
      url: view.Url,
      label: String(view.Description || '').trim().slice(0, 80),
    });
    if (views.length === 4) break;
  }
  if (!views.length) return null;
  return {
    id: String(row.Id),
    name: String(row.Location || 'UDOT camera').trim().slice(0, 140) || 'UDOT camera',
    lat,
    lon,
    views,
  };
}

export async function fetchUdotCameras(apiKey) {
  if (!apiKey) {
    const err = new Error('UDOT_API_KEY not configured');
    err.code = 'NO_KEY';
    throw err;
  }
  if (cached?.apiKey === apiKey && Date.now() < cached.expires) return cached.rows;
  if (inFlight?.apiKey === apiKey) return inFlight.promise;
  const pending = { apiKey, promise: requestCameras(apiKey) };
  inFlight = pending;
  try {
    const rows = await pending.promise;
    cached = { apiKey, rows, expires: Date.now() + 120_000 };
    return rows;
  } finally {
    if (inFlight === pending) inFlight = null;
  }
}

async function requestCameras(apiKey) {
  const url = `${UDOT_URL}?key=${encodeURIComponent(apiKey)}&format=json`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) {
    const err = new Error('UDOT camera feed failed');
    err.code = 'UPSTREAM';
    throw err;
  }
  const all = await resp.json();
  if (!Array.isArray(all)) {
    const err = new Error('UDOT camera feed was not a list');
    err.code = 'SHAPE';
    throw err;
  }
  return all.map(normalizeUdotCamera).filter(Boolean);
}
