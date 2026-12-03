const {spawnSync} = require('node:child_process');
const {resolve} = require('node:path');
const {readAppSettings, portalEnvironment} = require('../config/appsettings.cjs');
const {readProjectEnvironment, readPortalSecrets} = require('../config/environment.cjs');

const root = resolve(__dirname, '..');
const settings = readAppSettings(root);
const command = process.argv[2];

if (command === 'check') {
  const environment = readProjectEnvironment(root);
  const source = environment.EMAP_CONFIG_SOURCE === 'environment'
    && (!process.env.EMAP_APPSETTINGS || process.env.EMAP_CONFIG_SOURCE === 'environment')
    ? 'Deployment environment' : 'appsettings.json';
  console.log(Object.keys(settings).length ? source + ' settings are valid.' : source + ' has no shared overrides.');
} else if (command === 'portal-startup') {
  const portal = settings.portal ?? {};
  if (portal.target !== undefined && portal.target !== 'production') {
    throw new Error('npm run portal starts the localhost Production launcher. Use portal:operational for the selected target.');
  }
  if (portal.databaseName !== undefined && portal.databaseName !== 'MappedIn3DModels') {
    throw new Error('portal.databaseName does not match the Production target');
  }
  const origin = portal.httpsOrigin ?? 'https://localhost:3443';
  const internalPort = portal.internalPort ?? 3107;
  const url = new URL(origin);
  if (url.hostname !== 'localhost') throw new Error('npm run portal expects a localhost HTTPS origin');
  const certificateThumbprint = portal.certificateThumbprint ?? null;
  const useConfiguredProxy = origin !== 'https://localhost:3443' || internalPort !== 3107 || certificateThumbprint !== null;
  if (useConfiguredProxy && !certificateThumbprint) {
    throw new Error('portal.certificateThumbprint is required for a custom local HTTPS proxy');
  }
  const secrets = readPortalSecrets(root);
  const hasSqlPassword = Boolean(secrets.PORTAL_DB_PASSWORD);
  const hasJwtSecret = Boolean(secrets.PORTAL_JWT_SECRET);
  console.log(JSON.stringify({
    origin, externalPort: Number(url.port || 443), internalPort, useConfiguredProxy, certificateThumbprint,
    useSharedPortalSettings: Object.keys(portal).length > 0 || hasSqlPassword || hasJwtSecret,
    hasSqlPassword, hasJwtSecret,
    portalEnvironment: portalEnvironment(settings, {})
  }));
} else if (command === 'web-predev' || command === 'backend-predev') {
  const frontend = command === 'web-predev';
  const configuredPort = frontend ? settings.web?.devPort : settings.web?.backendPort;
  if (configuredPort === undefined) {
    // Retain the old development command and its default port for legacy setups.
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const result = spawnSync(npx, ['--yes', 'kill-port', frontend ? '3000' : '3002'], {
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
} else {
  throw new Error('Unknown appsettings command');
}
