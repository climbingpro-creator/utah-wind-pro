import { describe, expect, it } from 'vitest';
import { camerasForMeter, camerasNearMeters } from './roadCameras';
import { normalizeUdotCamera } from '../../../../api/lib/udotCameras.js';

const METER = { id: 'rwis', name: 'I-15 @ Tremonton', lat: 41.71, lon: -112.17 };

describe('camerasNearMeters', () => {
  it('keeps a camera beside the meter and drops one across the valley', () => {
    const near = {
      id: 'c1',
      name: 'I-15 @ MP 382',
      lat: 41.714,
      lon: -112.17,
      views: [{ id: '1', url: 'https://www.udottraffic.utah.gov/map/Cctv/1', label: '' }],
    };
    const far = {
      id: 'c2',
      name: 'Salt Lake',
      lat: 40.7,
      lon: -111.9,
      views: [{ id: '2', url: 'https://www.udottraffic.utah.gov/map/Cctv/2', label: '' }],
    };
    const rows = camerasNearMeters([near, far], [METER]);
    expect(rows.map(row => row.id)).toEqual(['c1']);
    expect(rows[0].station).toBe('I-15 @ Tremonton');
    expect(rows[0].miles).toBeLessThan(1.5);
  });

  it('drops a view that is not a UDOT snapshot', () => {
    const rows = camerasNearMeters([{
      id: 'bad',
      name: 'Other host',
      lat: 41.711,
      lon: -112.171,
      views: [{ id: '9', url: 'https://example.com/live.jpg', label: '' }],
    }], [METER]);
    expect(rows).toEqual([]);
  });

  it('lists the closest cameras for one meter', () => {
    const cameras = [0.01, 0.02, 0.2].map((step, index) => ({
      id: `c${index}`,
      name: `Cam ${index}`,
      lat: 41.71 + step,
      lon: -112.17,
      views: [{ id: String(index), url: `https://www.udottraffic.utah.gov/map/Cctv/${index + 10}`, label: '' }],
    }));
    const rows = camerasForMeter(cameras, METER, 1.5, 2);
    expect(rows.map(row => row.id)).toEqual(['c0', 'c1']);
  });
});

describe('normalizeUdotCamera', () => {
  it('keeps an enabled Utah view and drops a disabled one', () => {
    const row = normalizeUdotCamera({
      Id: 42,
      Latitude: 41.71,
      Longitude: -112.17,
      Location: 'I-15 @ Tremonton',
      Views: [
        { Id: 7, Url: 'https://www.udottraffic.utah.gov/map/Cctv/7', Status: 'Enabled', Description: 'North' },
        { Id: 8, Url: 'http://www.udottraffic.utah.gov/map/Cctv/8', Status: 'Enabled', Description: 'Plain http' },
        { Id: 9, Url: 'https://www.udottraffic.utah.gov/map/Cctv/9', Status: 'Disabled', Description: 'Off' },
      ],
    });
    expect(row.views.map(view => view.id)).toEqual(['7']);
    expect(row.name).toBe('I-15 @ Tremonton');
  });

  it('drops a camera outside Utah', () => {
    expect(normalizeUdotCamera({
      Id: 1,
      Latitude: 45,
      Longitude: -112,
      Views: [{ Id: 1, Url: 'https://www.udottraffic.utah.gov/map/Cctv/1', Status: 'Enabled' }],
    })).toBeNull();
  });
});
