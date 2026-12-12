import { deflectFlow, terrainWeight } from './terrainWind.js';

function shiftMeters(lat, lon, eastM, northM) {
  return {
    lat: lat + northM / 110540,
    lon: lon + eastM / (111320 * Math.cos((lat * Math.PI) / 180)),
  };
}

export function estimateWindAt(validStations, cellLat, cellLng, sampleElevation, zoom, step) {
  let wSum = 0;
  let uSum = 0;
  let vSum = 0;
  let spdSum = 0;

  for (const s of validStations) {
    const sLat = s.lat;
    const sLng = s.lon ?? s.lng;
    const dlat = cellLat - sLat;
    const dlng = (cellLng - sLng) * Math.cos(cellLat * Math.PI / 180);
    let d2 = dlat * dlat + dlng * dlng;
    if (d2 < 1e-8) d2 = 1e-8;
    // Real stations get full weight; Open-Meteo model gets 10%
    const isModel = s.source === 'open-meteo' || s.id?.startsWith('OM_');
    const w = (1 / d2) * (isModel ? 0.1 : 1);

    const toDir = (s.windDir + 180) % 360;
    const rad = (toDir * Math.PI) / 180;
    const spd = s.windSpeed;
    uSum += w * spd * Math.sin(rad);
    vSum += w * spd * (-Math.cos(rad));
    spdSum += w * spd;
    wSum += w;
  }

  if (wSum > 0) {
    let u = uSum / wSum;
    let v = vSum / wSum;
    if (typeof sampleElevation === 'function' && terrainWeight(zoom) > 0 && Math.hypot(u, v) >= 1.5) {
      const speed = Math.hypot(u, v);
      const eastUnit = u / speed;
      const northUnit = -v / speed;
      const at = (eastM, northM) => {
        const p = shiftMeters(cellLat, cellLng, eastM, northM);
        return sampleElevation(p.lat, p.lon);
      };
      const flow = deflectFlow(u, -v, {
        here: sampleElevation(cellLat, cellLng),
        east: at(step, 0),
        west: at(-step, 0),
        north: at(0, step),
        south: at(0, -step),
        upwind: at(-eastUnit * step * 3, -northUnit * step * 3),
        downwind: at(eastUnit * step * 1.5, northUnit * step * 1.5),
        stepM: step,
      }, zoom);
      u = flow.u;
      v = -flow.v;
    }
    return [u, v, spdSum / wSum];
  }
  return null;
}
