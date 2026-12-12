/**
 * Keep a UDOT camera when it sits near a road meter.
 * The snapshot URL has to be UDOT's own camera page.
 * A camera across the valley is left off the map.
 */

export const CAMERA_MILES = 1.5;

const CAMERA_URL = /^https:\/\/www\.udottraffic\.utah\.gov\/map\/Cctv\/\d+$/;

function milesBetween(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * 69;
  const mid = ((lat1 + lat2) * Math.PI) / 360;
  const dLon = (lon2 - lon1) * 69 * Math.cos(mid);
  return Math.hypot(dLat, dLon);
}

function usableViews(camera) {
  const views = (camera?.views || []).filter(view => CAMERA_URL.test(view?.url || ''));
  if (views.length) return views.slice(0, 4);
  if (CAMERA_URL.test(camera?.url || '')) {
    return [{ id: String(camera.id), url: camera.url, label: '' }];
  }
  return [];
}

export function camerasNearMeters(cameras, meters, miles = CAMERA_MILES) {
  const sites = (meters || []).filter(meter => (
    meter && Number.isFinite(meter.lat) && Number.isFinite(meter.lon)
  ));
  if (!sites.length) return [];
  const out = [];
  for (const camera of cameras || []) {
    const views = usableViews(camera);
    if (!views.length) continue;
    if (!Number.isFinite(camera.lat) || !Number.isFinite(camera.lon)) continue;
    let best = null;
    for (const meter of sites) {
      const apart = milesBetween(camera.lat, camera.lon, meter.lat, meter.lon);
      if (apart <= miles && (!best || apart < best.miles)) {
        best = {
          miles: apart,
          station: meter.name || meter.id,
          stationId: meter.id,
        };
      }
    }
    if (!best) continue;
    out.push({
      id: String(camera.id),
      name: camera.name || 'UDOT camera',
      lat: camera.lat,
      lon: camera.lon,
      views,
      url: views[0].url,
      miles: Math.round(best.miles * 10) / 10,
      station: best.station,
      stationId: best.stationId,
    });
  }
  return out;
}

export function camerasForMeter(cameras, meter, miles = CAMERA_MILES, limit = 3) {
  if (!meter) return [];
  return camerasNearMeters(cameras, [meter], miles)
    .sort((a, b) => a.miles - b.miles)
    .slice(0, limit);
}
