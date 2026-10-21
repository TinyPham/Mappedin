import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

test('check-in counter markers stay 30px with 25px icons at every zoom band', () => {
  const css = fs.readFileSync(path.join(root, 'main', 'css', 'styles.css'), 'utf8');

  assert.match(
    css,
    /\.airport-poi-marker\[data-checkin-island\]:not\(\[data-checkin-island=""\]\)\s*\{[^}]*--airport-poi-circle-size:\s*30px;[^}]*--airport-poi-icon-size:\s*25px;/s
  );
});
