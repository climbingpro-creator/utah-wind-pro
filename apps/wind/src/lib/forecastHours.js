const HOUR_SECONDS = 3600;

// Hourly values are labeled by valid time. Accumulations end at that time.
// Start at the next whole-hour boundary and include only complete future buckets.
export function summarizeForecastHours(hourly, field, count, combine, nowMs) {
  const times = hourly?.time;
  const values = hourly?.[field];
  if (!Array.isArray(times) || !Array.isArray(values)) return null;
  const first = (Math.ceil(nowMs / 1000 / HOUR_SECONDS) + 1) * HOUR_SECONDS;
  const start = times.indexOf(first);
  if (start < 0) return null;
  let result = null;
  for (let offset = 0; offset < count; offset++) {
    const index = start + offset;
    const value = values[index];
    if (times[index] !== first + offset * HOUR_SECONDS || !Number.isFinite(value)) return null;
    result = result === null ? value : combine(result, value);
  }
  return result;
}

export function sumForecastRain(hourly, count, nowMs) {
  const sum = (a, b) => a + b;
  const rain = summarizeForecastHours(hourly, 'rain', count, sum, nowMs);
  const showers = summarizeForecastHours(hourly, 'showers', count, sum, nowMs);
  return rain === null || showers === null ? null : rain + showers;
}
