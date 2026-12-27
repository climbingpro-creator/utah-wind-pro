const MPH_PER_UNIT = new Map([
  ['km_h-1', 1 / 1.609344],
  ['m_s-1', 3600 / 1609.344],
  ['kt', 1852 / 1609.344],
]);

/**
 * Convert a National Weather Service wind value, such as
 * { unitCode: 'wmoUnit:km_h-1', value: 5.544 }, to mph.
 * A unit we don't recognize gives null, because a guess can be several times off.
 */
export function nwsWindToMph(quantity) {
  const unit = String(quantity?.unitCode ?? '').replace(/^\w+:/, '');
  const factor = MPH_PER_UNIT.get(unit);
  return factor && Number.isFinite(quantity.value) ? quantity.value * factor : null;
}
