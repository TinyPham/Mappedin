import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigFromFile } from 'vite';
import test from 'node:test';

const source = await readFile(new URL('../../vite.config.ts', import.meta.url), 'utf8');
const mainHtml = await readFile(new URL('../../main/html/index.html', import.meta.url), 'utf8');

test('Vite opens the clean root URL and enables the root-entry rewrite plugin', () => {
  assert.match(source, /createRootEntryRewritePlugin\(\)/);
  assert.match(source, /open:\s*['"]\/['"]/);
});

test('main HTML entry uses root-safe asset URLs when the browser location is slash', () => {
  assert.match(mainHtml, /href=["']\/main\/css\/responsive\.css["']/);
  assert.match(mainHtml, /src=["']\/main\/main-function\/index\.ts["']/);
  assert.doesNotMatch(mainHtml, /(?:href|src)=["']\.\.\//);
});


test('Vite serves imported model assets as modules and proxies runtime asset requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'emap-vite-proxy-'));
  const previousSettings = process.env.EMAP_APPSETTINGS;
  const previousSource = process.env.EMAP_CONFIG_SOURCE;
  try {
    const configPath = join(root, 'appsettings.json');
    await writeFile(configPath, JSON.stringify({ web: { backendPort: 4312 } }));
    process.env.EMAP_APPSETTINGS = configPath;
    delete process.env.EMAP_CONFIG_SOURCE;
    const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' }, 'vite.config.ts');
    const proxy = config.server.proxy['/Model3D'];
    assert.equal(proxy.target, 'http://127.0.0.1:4312');
    for (const path of ['/Model3D/flb/manifest.json', '/Model3D/flb/font/helvetiker_bold.typeface.json']) {
      assert.equal(proxy.bypass({ url: `${path}?import` }), `${path}?import`);
      assert.equal(proxy.bypass({ url: path }), undefined);
    }
    assert.equal(proxy.bypass({ url: '/Model3D/ATM.glb?v=123' }), undefined);
  } finally {
    if (previousSettings === undefined) delete process.env.EMAP_APPSETTINGS;
    else process.env.EMAP_APPSETTINGS = previousSettings;
    if (previousSource === undefined) delete process.env.EMAP_CONFIG_SOURCE;
    else process.env.EMAP_CONFIG_SOURCE = previousSource;
    await rm(root, { recursive: true, force: true });
  }
});
