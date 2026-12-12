import { describe, expect, it } from 'vitest';
import { roadShareHash, roadShareTarget } from './roadShare';

describe('road share links', () => {
  it('reads a camera, a meter, or a road from the hash', () => {
    expect(roadShareTarget('#roads?camera=178262')).toEqual({ kind: 'camera', id: '178262' });
    expect(roadShareTarget('#roads?meter=1650170')).toEqual({ kind: 'meter', id: '1650170' });
    expect(roadShareTarget('#udot?road=SR-210%3A1%3A2')).toEqual({ kind: 'road', id: 'SR-210:1:2' });
  });

  it('ignores a roads page with no place', () => {
    expect(roadShareTarget('#roads')).toBeNull();
    expect(roadShareTarget('')).toBeNull();
    expect(roadShareTarget('#roads?other=1')).toBeNull();
  });

  it('round-trips a road id that contains colons', () => {
    const hash = roadShareHash('road', 'I-80:1650170:1650074');
    expect(roadShareTarget(hash)).toEqual({ kind: 'road', id: 'I-80:1650170:1650074' });
  });
});
