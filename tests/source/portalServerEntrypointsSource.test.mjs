import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const readScript = name => readFileSync(new URL(`../../scripts/${name}.mjs`, import.meta.url), 'utf8');

test('the operational Portal entry point explicitly selects operational mode', () => {
  const source = readScript('portalOperational');
  assert.match(source, /from '\.\/portalServerRuntime\.mjs'/);
  assert.match(source, /await startPortalServer\(\{\s*operational:\s*true\s*\}\);/);
  assert.doesNotMatch(source, /wp05ServeStaging/);
});

test('the legacy WP05 entry point explicitly selects staging mode', () => {
  const source = readScript('wp05ServeStaging');
  assert.match(source, /from '\.\/portalServerRuntime\.mjs'/);
  assert.match(source, /await startPortalServer\(\{\s*operational:\s*false\s*\}\);/);
});

test('the shared Portal runtime handles the configuration check before starting workers and listening', () => {
  const source = readScript('portalServerRuntime');
  assert.match(source, /export async function startPortalServer\(\{\s*operational\s*\}\)/);
  assert.doesNotMatch(source, /process\.argv\[1\]/);
  assert.match(source, /if\(process\.argv\.includes\('--check'\)\)[^\n]+pool\.close\(\);process\.exit\(0\);/);
  const check = source.indexOf("process.argv.includes('--check')");
  const workers = source.indexOf('const stopOutbox=startReleaseOutbox(');
  const listener = source.indexOf('app.listen(');
  assert.ok(check < workers && workers < listener);
});
