/** Runs last: undoes every migration, checks the result, then applies them again. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pairWatch, reset, sql, sqlFile } from './harness.mjs';

const dir = (name) => fileURLToPath(new URL(`../../supabase/${name}/`, import.meta.url));
const migrations = readdirSync(dir('migrations')).filter((f) => f.endsWith('.sql')).sort();

const shape = () => sql(`
  SELECT table_name || '.' || column_name || ' ' || data_type FROM information_schema.columns WHERE table_schema = 'public'
  UNION ALL SELECT 'policy ' || tablename || ' ' || policyname FROM pg_policies
  ORDER BY 1`);

test('every migration has a rollback that works with data in place, and can be applied again', async () => {
  reset();
  await pairWatch();
  const migrated = shape();

  for (const file of [...migrations].reverse()) sqlFile(dir('rollbacks') + file.replace(/\.sql$/, '.down.sql'));
  const rolledBack = shape();
  assert.ok(!rolledBack.some((line) => line.startsWith('watch_tokens') || line.startsWith('emergency_contacts')));
  assert.ok(rolledBack.includes('policy garmin_devices Users can link devices'));
  assert.equal(sql('SELECT count(*) FROM garmin_devices')[0], '1', 'session links survive');
  assert.equal(sql("SELECT relrowsecurity FROM pg_class WHERE relname = 'emergency_alerts'")[0], 't');

  for (const file of migrations) sqlFile(dir('migrations') + file);
  assert.deepEqual(shape(), migrated);
});
