// Prefer a project-provided Playwright installation. For the isolated local
// acceptance run, also support the disposable installation outside the repo.
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

export function getChromium() {
  try {
    return require('playwright').chromium;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return require(join(tmpdir(), 'wp02-browser-test-tools', 'node_modules', 'playwright')).chromium;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error('WP02 browser tests require Playwright: install playwright locally or in the temporary wp02-browser-test-tools directory.', { cause: error });
  }
}
