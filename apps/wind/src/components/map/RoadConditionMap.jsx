import { useEffect, useMemo, useRef, useState } from 'react';
import MapGL, { Source, Layer, Popup, NavigationControl } from 'react-map-gl/maplibre';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { camerasForMeter, camerasNearMeters } from '../../lib/roadCameras';
import { applyRoadShare, clearRoadShare, roadShareUrl } from '../../lib/roadShare';
import { normalizeStation, roadHazardSentence, roadLines, surfaceKind, windCarries } from '../../lib/roadState';
import { traceRoadLines } from '../../lib/roadTrace';
import { classifyTerrain, pathCrosses } from '../../lib/terrainWind';
import { loadUtahElevation } from '../../lib/terrariumSampler';
import WindStreamLayer from './WindStreamLayer';

const BASEMAP_STYLE = 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json';

const VIEW = {
  longitude: -111.6,
  latitude: 39.4,
  zoom: 6.2,
  pitch: 0,
  bearing: 0,
};

const FINE_POINTER = typeof window !== 'undefined'
  && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

const UTAH_BOUNDS = [[-114.1, 36.95], [-109.04, 42.05]];

const SURFACE_COLOR = {
  dry: '#34d399',
  damp: '#fbbf24',
  wet: '#38bdf8',
  snow: '#f8fafc',
  ice: '#a5b4fc',
  unknown: '#64748b',
};

const KIND_RANK = { unknown: 0, dry: 1, damp: 2, wet: 3, snow: 4, ice: 5 };

function colorForSpeed(speed) {
  if (speed == null || speed < 3) return 'rgb(100,116,139)';
  if (speed < 6) return 'rgb(56,189,248)';
  if (speed < 10) return 'rgb(34,211,238)';
  if (speed < 15) return 'rgb(74,222,128)';
  if (speed < 20) return 'rgb(250,204,21)';
  if (speed < 25) return 'rgb(251,146,60)';
  return 'rgb(248,113,113)';
}

function createWindArrowImage(size = 128) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = 'rgba(255,255,255,1)';
  ctx.strokeStyle = 'rgba(255,255,255,1)';
  ctx.lineWidth = size * 0.13;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const cx = size / 2;
  ctx.beginPath();
  ctx.arc(cx, size * 0.86, size * 0.085, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx, size * 0.86);
  ctx.lineTo(cx, size * 0.34);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, size * 0.10);
  ctx.lineTo(cx - size * 0.20, size * 0.42);
  ctx.lineTo(cx + size * 0.20, size * 0.42);
  ctx.closePath();
  ctx.fill();
  return ctx.getImageData(0, 0, size, size);
}

function CameraShot({ camera }) {
  const [viewId, setViewId] = useState(camera.views?.[0]?.id || '');
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    setViewId(camera.views?.[0]?.id || '');
    setFailed(false);
    setTick(Date.now());
  }, [camera.id]);
  useEffect(() => {
    const timer = window.setInterval(() => setTick(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [camera.id]);
  const views = camera.views || [];
  const view = views.find(item => item.id === viewId) || views[0];
  const src = view ? `${view.url}?lf=${tick}` : '';
  return (
    <div className="mt-1">
      <p className="text-[11px] text-slate-600">UDOT snapshot. It refreshes while this stays open.</p>
      {failed || !src ? (
        <p className="mt-1">Camera view unavailable</p>
      ) : (
        <img
          src={src}
          alt={camera.name || 'UDOT camera'}
          width={1280}
          height={720}
          className="mt-2 max-h-[52vh] w-full rounded bg-slate-950 object-contain"
          onError={() => setFailed(true)}
        />
      )}
      {views.length > 1 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {views.map((item, index) => (
            <button
              key={item.id}
              type="button"
              className="rounded bg-slate-200 px-1.5 py-0.5"
              onClick={() => {
                setViewId(item.id);
                setFailed(false);
              }}
            >
              {item.label || `View ${index + 1}`}
            </button>
          ))}
        </div>
      )}
      {view?.url && (
        <a className="mt-1 inline-block font-semibold text-sky-700" href={view.url} target="_blank" rel="noreferrer">
          Open live view
        </a>
      )}
    </div>
  );
}

function CopyPlaceLink({ kind, id }) {
  const [note, setNote] = useState('');
  return (
    <button
      type="button"
      className="font-semibold text-sky-700"
      onClick={() => {
        const url = roadShareUrl(kind, id);
        applyRoadShare(kind, id);
        const show = (text) => {
          setNote(text);
          window.setTimeout(() => setNote(''), 4000);
        };
        const fallback = () => {
          try {
            const box = document.createElement('textarea');
            box.value = url;
            box.setAttribute('readonly', '');
            box.style.position = 'fixed';
            box.style.left = '-9999px';
            document.body.appendChild(box);
            box.select();
            const ok = document.execCommand('copy');
            box.remove();
            show(ok ? 'Link copied' : url);
          } catch {
            show(url);
          }
        };
        if (!navigator.clipboard?.writeText) {
          fallback();
          return;
        }
        const write = navigator.clipboard.writeText(url);
        const slow = new Promise((_, reject) => {
          window.setTimeout(() => reject(new Error('slow')), 700);
        });
        Promise.race([write, slow]).then(() => show('Link copied')).catch(fallback);
      }}
    >
      {note || 'Copy link'}
    </button>
  );
}

function MeterCameras({ meter, cameras, cameraState, onOpen }) {
  if (cameraState === 'off') return null;
  if (cameraState === 'loading') {
    return <p className="mt-1 text-[11px] text-slate-600">Cameras loading</p>;
  }
  if (cameraState === 'unavailable') {
    return <p className="mt-1">Camera list unavailable</p>;
  }
  const near = camerasForMeter(cameras, meter);
  if (!near.length) return <p className="mt-1">No UDOT camera within 1.5 miles</p>;
  return (
    <div className="mt-1 flex flex-col items-start gap-1">
      {near.map(cam => (
        <button
          key={cam.id}
          type="button"
          className="text-left font-semibold text-sky-700"
          onClick={() => onOpen(cam)}
        >
          {cam.miles < 0.1
            ? `Live view at the meter · ${cam.name}`
            : `Live view · ${cam.miles} mi · ${cam.name}`}
        </button>
      ))}
    </div>
  );
}

function ensureWindArrowImage(map) {
  if (!map || map.hasImage?.('wind-arrow')) return;
  try {
    map.addImage('wind-arrow', createWindArrowImage(128), { sdf: true, pixelRatio: 2 });
  } catch {
    /* style reload can race the first add */
  }
}

function terrainExaggeration() {
  const ios = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
  return ios ? 0.8 : 1.3;
}

function addTerrain(map) {
  if (!map) return;
  const ios = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
  if (!map.getSource('terrain-dem')) {
    map.addSource('terrain-dem', {
      type: 'raster-dem',
      tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
      encoding: 'terrarium',
      tileSize: 256,
      maxzoom: ios ? 12 : 14,
    });
  }
  map.setTerrain({ source: 'terrain-dem', exaggeration: terrainExaggeration() });
  if (!map.getLayer('hillshade')) {
    const before = map.getStyle()?.layers?.find(layer => layer.type === 'symbol')?.id;
    map.addLayer({
      id: 'hillshade',
      type: 'hillshade',
      source: 'terrain-dem',
      paint: {
        'hillshade-exaggeration': 0.5,
        'hillshade-shadow-color': '#000000',
        'hillshade-highlight-color': 'rgba(255, 255, 255, 0.05)',
        'hillshade-accent-color': '#1a1a2e',
        'hillshade-illumination-direction': 315,
        'hillshade-illumination-anchor': 'viewport',
      },
    }, before);
  } else {
    map.setLayoutProperty('hillshade', 'visibility', 'visible');
  }
}

function setRoadTerrain(map, on) {
  if (!map?.getStyle?.()) return;
  if (on) {
    addTerrain(map);
    if (map.getPitch() < 20) map.easeTo({ pitch: 50, duration: 450 });
    return;
  }
  try { map.setTerrain(null); } catch { /* style not ready */ }
  if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', 'none');
  if (map.getPitch() > 5) map.easeTo({ pitch: 0, duration: 350 });
}

export default function RoadConditionMap({
  stations: stationsProp,
  carries: carriesProp,
  cameras = [],
  cameraState = 'off',
  windField = true,
  terrain3d = false,
  share = null,
  shareLinks = false,
  metersReady = false,
  camerasReady = false,
  selected: selectedProp,
  onSelect: onSelectProp,
  sampleElevation: sampleProp = null,
  frame = null,
}) {
  const mapRef = useRef(null);
  const [mapObj, setMapObj] = useState(null);
  const [ownStations, setOwnStations] = useState([]);
  const [ownSample, setOwnSample] = useState(null);
  const [innerSelected, setInnerSelected] = useState(null);
  const [roadPick, setRoadPick] = useState(null);
  const [cameraPick, setCameraPick] = useState(null);
  const [highways, setHighways] = useState(null);
  const [roadsReady, setRoadsReady] = useState(false);
  const [shareMiss, setShareMiss] = useState('');
  const shareHold = useRef(Boolean(share?.id));
  const appliedShare = useRef('');
  const stations = stationsProp ?? ownStations;
  const sampleElevation = sampleProp ?? ownSample;
  const selected = selectedProp !== undefined ? selectedProp : innerSelected;
  const onSelect = onSelectProp || setInnerSelected;

  useEffect(() => {
    if (!mapObj || frame) return;
    setRoadTerrain(mapObj, terrain3d);
  }, [mapObj, frame, terrain3d]);

  useEffect(() => {
    let cancel = false;
    fetch('/utah-highways.json')
      .then(resp => (resp.ok ? resp.json() : null))
      .then(body => {
        if (cancel) return;
        setHighways(body && typeof body === 'object' ? body : {});
        setRoadsReady(true);
      })
      .catch(() => {
        if (cancel) return;
        setHighways({});
        setRoadsReady(true);
      });
    return () => { cancel = true; };
  }, []);

  useEffect(() => {
    if (stationsProp) return undefined;
    let cancel = false;
    fetch('/api/weather?source=udot-roads')
      .then(resp => resp.json())
      .then(body => {
        if (cancel || !Array.isArray(body.stations)) return;
        setOwnStations(body.stations.map(row => normalizeStation(row)).filter(Boolean));
      })
      .catch(() => {});
    loadUtahElevation()
      .then(sample => {
        if (!cancel && sample) setOwnSample(() => sample);
      })
      .catch(() => {});
    return () => { cancel = true; };
  }, [stationsProp]);

  const carries = useMemo(() => {
    if (carriesProp) return carriesProp;
    return windCarries(stations).map(carry => ({
      ...carry,
      ...(sampleElevation
        ? classifyTerrain(
          { lat: carry.fromLat, lon: carry.fromLon },
          { lat: carry.toLat, lon: carry.toLon },
          sampleElevation,
        )
        : { terrain: 'unavailable' }),
    }));
  }, [carriesProp, stations, sampleElevation]);

  const live = useMemo(() => (stations || []).filter(s => !s.stale), [stations]);
  const dots = useMemo(() => ({
    type: 'FeatureCollection',
    features: live.map(s => ({
      type: 'Feature',
      properties: {
        id: s.id,
        color: SURFACE_COLOR[surfaceKind(s.surface)] || SURFACE_COLOR.unknown,
      },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    })),
  }), [live]);
  const arrows = useMemo(() => ({
    type: 'FeatureCollection',
    features: live
      .filter(s => s.dir != null && s.speed != null && s.speed >= 2)
      .map(s => ({
        type: 'Feature',
        properties: {
          id: s.id,
          rotation: (s.dir + 180) % 360,
          speed: s.speed,
          color: colorForSpeed(s.speed),
        },
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      })),
  }), [live]);
  const nearCameras = useMemo(
    () => camerasNearMeters(cameras, stations),
    [cameras, stations],
  );
  const cameraPoints = useMemo(() => ({
    type: 'FeatureCollection',
    features: nearCameras.map(cam => ({
      type: 'Feature',
      properties: { id: cam.id },
      geometry: { type: 'Point', coordinates: [cam.lon, cam.lat] },
    })),
  }), [nearCameras]);
  const windStations = useMemo(() => live.map(s => ({
    id: s.id,
    lat: s.lat,
    lon: s.lon,
    windSpeed: s.speed,
    windDir: s.dir,
    obsTime: s.obsTime,
    source: 'udot',
  })), [live]);
  const segments = useMemo(() => traceRoadLines(roadLines(live), highways), [live, highways]);
  const roads = useMemo(() => ({
    type: 'FeatureCollection',
    features: segments
      .slice()
      .sort((a, b) => (KIND_RANK[a.kind] || 0) - (KIND_RANK[b.kind] || 0))
      .map(seg => ({
        type: 'Feature',
        properties: {
          id: seg.id,
          color: SURFACE_COLOR[seg.kind] || SURFACE_COLOR.unknown,
        },
        geometry: { type: 'LineString', coordinates: seg.coordinates },
      })),
  }), [segments]);
  const paths = useMemo(() => ({
    type: 'FeatureCollection',
    features: (carries || []).filter(pathCrosses).map(c => ({
      type: 'Feature',
      properties: { from: c.from, to: c.to },
      geometry: { type: 'LineString', coordinates: [[c.fromLon, c.fromLat], [c.toLon, c.toLat]] },
    })),
  }), [carries]);

  useEffect(() => {
    if (!shareLinks || frame) return;
    const key = share?.id ? `${share.kind}:${share.id}` : '';
    if (!key) {
      if (appliedShare.current) {
        appliedShare.current = '';
        shareHold.current = false;
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
        setShareMiss('');
      }
      return;
    }
    if (appliedShare.current !== key) shareHold.current = true;
  }, [share, shareLinks, frame, onSelect]);

  useEffect(() => {
    if (!shareLinks || frame) return;
    if (cameraPick?.id) {
      applyRoadShare('camera', cameraPick.id);
      return;
    }
    if (selected?.id) {
      applyRoadShare('meter', selected.id);
      return;
    }
    if (roadPick?.id) {
      applyRoadShare('road', roadPick.id);
      return;
    }
    if (shareHold.current) return;
    clearRoadShare();
  }, [shareLinks, frame, cameraPick, selected, roadPick]);

  useEffect(() => {
    if (frame || !share?.id || !mapObj) return;
    const key = `${share.kind}:${share.id}`;
    if (appliedShare.current === key) return;

    if (share.kind === 'meter') {
      if (!metersReady) return;
      const found = (stations || []).find(s => s.id === share.id);
      appliedShare.current = key;
      shareHold.current = false;
      if (!found) {
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
        setShareMiss('That wind meter is not on this map.');
        return;
      }
      setShareMiss('');
      setCameraPick(null);
      setRoadPick(null);
      onSelect(found);
      mapObj.easeTo({ center: [found.lon, found.lat], zoom: Math.max(mapObj.getZoom(), 11.5), duration: 500 });
      return;
    }

    if (share.kind === 'camera') {
      if (!camerasReady || !metersReady) return;
      appliedShare.current = key;
      shareHold.current = false;
      if (cameraState === 'unavailable') {
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
        setShareMiss('Camera list unavailable.');
        return;
      }
      const cam = nearCameras.find(item => item.id === share.id);
      if (!cam) {
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
        setShareMiss('That camera is not on this map.');
        return;
      }
      setShareMiss('');
      setRoadPick(null);
      onSelect(null);
      setCameraPick(cam);
      mapObj.easeTo({ center: [cam.lon, cam.lat], zoom: Math.max(mapObj.getZoom(), 12.5), duration: 500 });
      return;
    }

    if (share.kind === 'road') {
      if (!metersReady || !roadsReady) return;
      const seg = segments.find(item => item.id === share.id);
      appliedShare.current = key;
      shareHold.current = false;
      if (!seg?.coordinates?.length) {
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
        setShareMiss('That road is not on this map.');
        return;
      }
      setShareMiss('');
      setCameraPick(null);
      onSelect(null);
      setRoadPick(seg);
      const lngs = seg.coordinates.map(point => point[0]);
      const lats = seg.coordinates.map(point => point[1]);
      mapObj.fitBounds(
        [[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]],
        { padding: 72, duration: 500, pitch: 0 },
      );
    }
  }, [
    share, mapObj, frame, stations, nearCameras, segments,
    metersReady, camerasReady, roadsReady, cameraState, onSelect,
  ]);

  return (
    <div className="relative h-full min-h-0 w-full">
    {shareMiss && (
      <div className="absolute left-2 right-2 top-2 z-30 mx-auto max-w-md rounded-lg bg-slate-950/95 px-3 py-2 text-sm text-slate-100">
        {shareMiss}
      </div>
    )}
    <MapGL
      ref={mapRef}
      initialViewState={frame ? {
        longitude: frame.longitude,
        latitude: frame.latitude,
        zoom: frame.zoom ?? 10,
        pitch: frame.pitch ?? 48,
        bearing: frame.bearing ?? 0,
      } : VIEW}
      mapLib={maplibregl}
      mapStyle={BASEMAP_STYLE}
      style={{ width: '100%', height: '100%' }}
      attributionControl={false}
      minZoom={5}
      maxZoom={15}
      interactiveLayerIds={['road-cameras', 'road-camera-clusters', 'road-line', 'road-dots', 'road-arrows']}
      onMouseMove={FINE_POINTER ? (event) => {
        const map = mapRef.current?.getMap?.();
        if (!map) return;
        const layers = ['road-cameras', 'road-camera-clusters', 'road-line', 'road-dots', 'road-arrows']
          .filter(id => map.getLayer(id));
        if (!layers.length) return;
        const hit = map.queryRenderedFeatures(event.point, { layers });
        map.getCanvas().style.cursor = hit?.length ? 'pointer' : '';
      } : undefined}
      onClick={(event) => {
        const map = mapRef.current?.getMap?.();
        const pad = 8;
        const bbox = event.point
          ? [[event.point.x - pad, event.point.y - pad], [event.point.x + pad, event.point.y + pad]]
          : event.point;
        const layers = map
          ? ['road-cameras', 'road-camera-clusters', 'road-line', 'road-dots', 'road-arrows'].filter(id => map.getLayer(id))
          : [];
        const hits = map && layers.length
          ? map.queryRenderedFeatures(bbox, { layers })
          : (event.features || []);
        const meterHit = hits?.find(hit => hit.layer?.id === 'road-dots' || hit.layer?.id === 'road-arrows');
        if (meterHit) {
          setCameraPick(null);
          setRoadPick(null);
          const found = live.find(s => s.id === String(meterHit.properties.id));
          onSelect(found || null);
          return;
        }
        const cameraHit = hits?.find(hit => hit.layer?.id === 'road-cameras');
        if (cameraHit) {
          setCameraPick(nearCameras.find(cam => cam.id === String(cameraHit.properties.id)) || null);
          setRoadPick(null);
          onSelect(null);
          return;
        }
        const lineHit = hits?.find(hit => hit.layer?.id === 'road-line');
        if (lineHit) {
          setCameraPick(null);
          setRoadPick(segments.find(seg => seg.id === String(lineHit.properties.id)) || null);
          onSelect(null);
          return;
        }
        const clusterHit = hits?.find(hit => hit.layer?.id === 'road-camera-clusters');
        if (clusterHit && map) {
          const source = map.getSource('road-cameras');
          const clusterId = clusterHit.properties?.cluster_id;
          const center = clusterHit.geometry?.coordinates;
          if (source?.getClusterExpansionZoom && clusterId != null && center) {
            Promise.resolve(source.getClusterExpansionZoom(Number(clusterId)))
              .then(zoom => {
                if (Number.isFinite(zoom)) map.easeTo({ center, zoom, duration: 350 });
              })
              .catch(() => {});
          }
          return;
        }
        setCameraPick(null);
        setRoadPick(null);
        onSelect(null);
      }}
      onLoad={() => {
        const map = mapRef.current?.getMap?.();
        if (!map) return;
        setMapObj(map);
        ensureWindArrowImage(map);
        map.on('styledata', () => ensureWindArrowImage(map));
        if (frame) {
          addTerrain(map);
          map.jumpTo({
            center: [frame.longitude, frame.latitude],
            zoom: frame.zoom ?? 10,
            pitch: frame.pitch ?? 48,
            bearing: frame.bearing ?? 0,
          });
          return;
        }
        map.fitBounds(UTAH_BOUNDS, { padding: 24, pitch: 0, duration: 0 });
      }}
    >
      <NavigationControl position="bottom-right" showCompass={false} />
      <WindStreamLayer
        map={mapObj}
        enabled={!!mapObj && windField}
        sampleElevation={sampleElevation}
        stations={windStations}
      />
      <Source id="road-conditions" type="geojson" data={roads}>
        <Layer
          id="road-case"
          type="line"
          layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          paint={{
            'line-color': '#0f172a',
            'line-width': ['interpolate', ['linear'], ['zoom'], 5, 7, 8, 11, 12, 16],
            'line-opacity': 0.45,
          }}
        />
        <Layer
          id="road-line"
          type="line"
          layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          paint={{
            'line-color': ['get', 'color'],
            'line-width': ['interpolate', ['linear'], ['zoom'], 5, 3.5, 8, 6.5, 12, 11],
            'line-opacity': 0.95,
          }}
        />
      </Source>
      <Source id="road-paths" type="geojson" data={paths}>
        <Layer
          id="road-path-line"
          type="line"
          paint={{
            'line-color': '#22d3ee',
            'line-width': 2.5,
            'line-opacity': 0.85,
          }}
        />
      </Source>
      <Source
        id="road-cameras"
        type="geojson"
        data={cameraPoints}
        cluster
        clusterRadius={46}
        clusterMaxZoom={11}
      >
        <Layer
          id="road-camera-clusters"
          type="circle"
          filter={['has', 'point_count']}
          paint={{
            'circle-color': '#0284c7',
            'circle-radius': ['step', ['get', 'point_count'], 11, 8, 14, 24, 18],
            'circle-opacity': 0.88,
            'circle-stroke-width': 1,
            'circle-stroke-color': '#f8fafc',
          }}
        />
        <Layer
          id="road-cameras"
          type="circle"
          filter={['!', ['has', 'point_count']]}
          paint={{
            'circle-radius': 5,
            'circle-color': '#f8fafc',
            'circle-stroke-width': 2,
            'circle-stroke-color': '#0284c7',
          }}
        />
      </Source>
      <Source id="road-dots" type="geojson" data={dots}>
        <Layer
          id="road-dots"
          type="circle"
          paint={{
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 4.5, 8, 6, 12, 8],
            'circle-color': ['get', 'color'],
            'circle-stroke-width': 1,
            'circle-stroke-color': 'rgba(15,23,42,0.7)',
          }}
        />
      </Source>
      <Source id="road-arrows" type="geojson" data={arrows}>
        <Layer
          id="road-arrows"
          type="symbol"
          layout={{
            'icon-image': 'wind-arrow',
            'icon-rotate': ['get', 'rotation'],
            'icon-rotation-alignment': 'map',
            'icon-pitch-alignment': 'map',
            'icon-allow-overlap': ['step', ['zoom'], false, 8, true],
            'icon-ignore-placement': ['step', ['zoom'], false, 8, true],
            'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.28, 8, 0.42, 12, 0.7],
            'symbol-sort-key': ['*', -1, ['get', 'speed']],
          }}
          paint={{
            'icon-color': ['get', 'color'],
            'icon-halo-color': 'rgba(0,0,0,0.65)',
            'icon-halo-width': 1.2,
          }}
        />
      </Source>
      {roadPick && (
        <Popup
          longitude={roadPick.coordinates[Math.floor(roadPick.coordinates.length / 2)][0]}
          latitude={roadPick.coordinates[Math.floor(roadPick.coordinates.length / 2)][1]}
          anchor="top"
          closeButton={false}
          onClose={() => setRoadPick(null)}
          className="road-popup"
        >
          <div className="max-w-[240px] text-xs leading-snug text-slate-900">
            <p className="font-semibold">{roadPick.route}</p>
            <p>{roadHazardSentence(roadPick)}</p>
            <p className="mt-1">{roadPick.from} to {roadPick.to}</p>
            {shareLinks && <p className="mt-1"><CopyPlaceLink kind="road" id={roadPick.id} /></p>}
          </div>
        </Popup>
      )}
      {selected && (
        <Popup
          longitude={selected.lon}
          latitude={selected.lat}
          anchor="top"
          closeButton={false}
          onClose={() => onSelect(null)}
          className="road-popup"
        >
          <div className="max-w-[220px] text-xs leading-snug text-slate-900">
            <p className="font-semibold">{selected.name}</p>
            <p>{selected.surface || 'Surface Data Unavailable'}</p>
            <p>Pavement {selected.pavementF == null ? 'Data Unavailable' : `${Math.round(selected.pavementF)}°F`}</p>
            <p>
              {selected.speed == null
                ? 'Wind Data Unavailable'
                : `${Math.round(selected.speed)} mph${selected.gust == null ? '' : `, gust ${Math.round(selected.gust)}`}${selected.dir == null ? '' : ` from ${Math.round(selected.dir)}°`}`}
            </p>
            {shareLinks && <p className="mt-1"><CopyPlaceLink kind="meter" id={selected.id} /></p>}
            <MeterCameras
              meter={selected}
              cameras={cameras}
              cameraState={cameraState}
              onOpen={(cam) => {
                setCameraPick(cam);
                onSelect(null);
              }}
            />
          </div>
        </Popup>
      )}
    </MapGL>
    {cameraPick && (
      <div className="absolute inset-x-2 bottom-2 z-30 mx-auto w-[min(96%,760px)] rounded-xl bg-white p-3 text-sm leading-snug text-slate-900 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-semibold">{cameraPick.name}</p>
            <p className="text-xs text-slate-600">
              {cameraPick.miles < 0.1
                ? `At ${cameraPick.station}`
                : `${cameraPick.miles} mi from ${cameraPick.station}`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {shareLinks && <CopyPlaceLink kind="camera" id={cameraPick.id} />}
            <button
              type="button"
              aria-label="Close camera"
              className="shrink-0 rounded px-2 py-0.5 text-lg leading-none text-slate-500"
              onClick={() => setCameraPick(null)}
            >
              ×
            </button>
          </div>
        </div>
        <CameraShot camera={cameraPick} />
      </div>
    )}
    </div>
  );
}
