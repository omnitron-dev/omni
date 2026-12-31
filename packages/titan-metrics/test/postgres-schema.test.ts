import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { METRICS_POSTGRES_SCHEMA_V1, METRICS_POSTGRES_SCHEMA_V2 } from '../src/index.js';

it('keeps the exact SQL of the published migration and replaces only the series lookup for new databases', () => {
  const original = METRICS_POSTGRES_SCHEMA_V1;
  expect(createHash('sha256').update(original.join(';\n')).digest('hex')).toBe('c86a488b520c1326254e42bf48de3e081d1e6f482d8db18a5347f79494811c08');
  expect(METRICS_POSTGRES_SCHEMA_V2).toEqual([
    original[0], original[1],
    'CREATE INDEX metrics_samples_name_app_time ON metrics_samples (name, app, timestamp DESC)',
    original[3], original[4],
  ]);
});
