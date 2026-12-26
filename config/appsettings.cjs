const {readFileSync} = require('node:fs');
const {basename, isAbsolute, resolve} = require('node:path');
const {assertPrivateConfigPath, readProjectEnvironment} = require('./environment.cjs');

const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value && !/[\r\n\0]/.test(value);
const identifier = value => text(value) && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;
const absolutePath = value => text(value) && isAbsolute(value);
const portalPort = value => port(value) && value >= 1024 && ![3000, 3002, 3005, 3007, 3017].includes(value);
const legacySections = new Set(['_instructions', 'AppSettings', 'ConnectionStrings', 'FlightData', 'Logging']);
const oneOf = (...values) => value => values.includes(value);
const clearable = validator => value => value === null || validator(value);

function endpoint(value, protocolAllowed, originOnly = false) {
  if (!text(value) || /[\u0000-\u0020\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return protocolAllowed(url) && !url.username && !url.password && !url.hash
      && (!originOnly || url.origin === value);
  } catch {
    return false;
  }
}

const httpsOrigin = value => endpoint(value, url => url.protocol === 'https:', true);
const origins = value => Array.isArray(value)
  && value.every(origin => endpoint(origin, url => ['http:', 'https:'].includes(url.protocol), true));
const flightUrl = value => endpoint(value, url => url.protocol === 'https:'
  || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '[::1]'
    || /^127(?:\.\d{1,3}){3}$/.test(url.hostname))));
const flightDatabase = {database: identifier, schema: identifier};
const boolean = value => typeof value === 'boolean';
const nonSecretFlightUrl = value => flightUrl(value) && ![...new URL(value).searchParams.keys()]
  .some(key => /token|password|secret|api.?key|credential|signature|authorization|^sig$/i.test(key));
const layout = {
  database: {server: text, name: text, user: text, encrypt: boolean, trustServerCertificate: boolean},
  auth: {adminUsername: text},
  flights: {
    source: oneOf('acisplth', 'legacy', 'remote'),
    acis: flightDatabase,
    legacy: flightDatabase,
    remote: {url: nonSecretFlightUrl}
  },
  web: {
    mobileMapOrigin: clearable(httpsOrigin), devPort: port, backendPort: port, host: text, allowedOrigins: origins, syncCatalogOnStartup: boolean
  },
  portal: {
    target: oneOf('independent', 'rehearsal', 'schema-rehearsal', 'production'),
    databaseServer: text,
    databaseName: text,
    databaseUser: text,
    deploymentId: text,
    operationalEnabled: oneOf('0', '1'),
    productionActivation: oneOf('approved'),
    internalPort: portalPort,
    httpsOrigin,
    legacyOrigin: clearable(httpsOrigin),
    assetRoot: absolutePath,
    sqlTlsCaFile: clearable(absolutePath),
    sqlTlsServerName: clearable(text),
    certificateThumbprint: value => typeof value === 'string' && /^[0-9a-fA-F]{40}$/.test(value)
  }
};

function validateObject(value, schema, prefix = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid appsettings.json field: ' + (prefix || 'root'));
  }
  for (const [key, item] of Object.entries(value)) {
    const field = prefix ? prefix + '.' + key : key;
    if (!Object.hasOwn(schema, key)) throw new Error('Unknown appsettings.json field: ' + field);
    const validator = schema[key];
    if (typeof validator !== 'function') validateObject(item, validator, field);
    else if (!validator(item)) throw new Error('Invalid appsettings.json field: ' + field);
  }
}

function validateSettings(settings, schema = layout) {
  validateObject(settings, schema);
  const ports = [settings.web?.devPort ?? 3000, settings.web?.backendPort ?? 3002,
    settings.portal?.internalPort ?? 3107,
    settings.portal?.httpsOrigin ? Number(new URL(settings.portal.httpsOrigin).port || 443) : 3443];
  if (new Set(ports).size !== ports.length) throw new Error('Web and Portal ports must be distinct in deployment config');
  return settings;
}

function fromEnvironment(env) {
  const optionalPort = key => !env[key] ? undefined
    : /^\d+$/.test(env[key]) ? Number(env[key]) : NaN;
  const clearable = key => env[key] === '' ? null : env[key];
  const optionalBoolean = key => !env[key] ? undefined : env[key] === 'true';
  // Explicit construction ensures credentials cannot reach Vite or the launcher status output.
  const compact = values => {
    const entries = Object.entries(values).filter(([, value]) => value !== undefined && value !== '');
    return entries.length ? Object.fromEntries(entries) : undefined;
  };
  return compact({
    database: env.DB_CONNECTION_STRING ? undefined : compact({
      server: env.DB_SERVER, name: env.DB_NAME, user: env.DB_USER,
      encrypt: optionalBoolean('DB_ENCRYPT'), trustServerCertificate: optionalBoolean('DB_TRUST_SERVER_CERTIFICATE')
    }),
    auth: compact({adminUsername: env.ADMIN_USERNAME}),
    flights: compact({
      source: env.FLIGHT_DATA_SOURCE,
      acis: compact({database: env.FLIGHT_ACIS_DB_NAME, schema: env.FLIGHT_ACIS_DB_SCHEMA}),
      legacy: compact({database: env.FLIGHT_DB_NAME, schema: env.FLIGHT_DB_SCHEMA}),
      remote: compact({url: env.FLIGHT_FEED_URL})
    }),
    web: compact({
      devPort: optionalPort('VITE_PORT'), backendPort: optionalPort('PORT'), host: env.HOST,
      allowedOrigins: env.ALLOWED_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean),
      syncCatalogOnStartup: env.STARTUP_CATALOG_SYNC === undefined ? undefined : env.STARTUP_CATALOG_SYNC === '1'
    }),
    portal: compact({
      target: env.PORTAL_DEPLOYMENT_TARGET,
      databaseServer: env.PORTAL_DB_SERVER,
      databaseName: env.PORTAL_DB_NAME,
      databaseUser: env.PORTAL_DB_USER,
      deploymentId: env.PORTAL_DEPLOYMENT_ID,
      operationalEnabled: env.PORTAL_OPERATIONAL_ENABLED,
      productionActivation: env.PORTAL_PRODUCTION_ACTIVATION,
      internalPort: optionalPort('PORTAL_PORT'),
      httpsOrigin: env.PORTAL_HTTPS_ORIGIN,
      legacyOrigin: clearable('PORTAL_LEGACY_ORIGIN'),
      assetRoot: env.PORTAL_ASSET_ROOT,
      sqlTlsCaFile: clearable('PORTAL_DB_TLS_CA_FILE'),
      sqlTlsServerName: clearable('PORTAL_DB_TLS_SERVER_NAME'),
      certificateThumbprint: env.PORTAL_CERT_THUMBPRINT
    })
  }) ?? {};
}

function readAppSettings(root, env = process.env) {
  const runtime = readProjectEnvironment(root, env);
  if (runtime.EMAP_CONFIG_SOURCE === 'environment' && (!env.EMAP_APPSETTINGS || env.EMAP_CONFIG_SOURCE === 'environment')) {
    return validateSettings(fromEnvironment(runtime), {
      ...layout, flights: {...layout.flights, remote: {url: flightUrl}}
    });
  }
  const configured = env.EMAP_APPSETTINGS;
  const file = resolve(root, configured || 'appsettings.json');
  if (basename(file).toLowerCase() !== 'appsettings.json') {
    throw new Error('EMAP_APPSETTINGS must point to a file named appsettings.json');
  }
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !configured) return {};
    throw new Error('Unable to read ' + (configured ? 'EMAP_APPSETTINGS' : 'appsettings.json') + ': ' + file, {cause: error});
  }
  assertPrivateConfigPath(root, file);
  let settings;
  try {
    settings = JSON.parse(source.replace(/^\ufeff/, ''));
  } catch {
    throw new Error('Invalid JSON in appsettings.json: ' + file);
  }
  // Older installs may already have a root appsettings.json. Retain the
  // established lookup for this format in the legacy backend readers.
  if (!configured && settings && !Array.isArray(settings) && typeof settings === 'object') {
    const keys = Object.keys(settings);
    if (keys.length && keys.every(key => legacySections.has(key))) return {};
  }
  return validateSettings(settings);
}

// Explicit process DB overrides keep maintenance scripts pinned to their requested database.
function readDatabaseEnvironment(root, env = process.env) {
  const runtime = readProjectEnvironment(root, env);
  const database = readAppSettings(root, env).database;
  if (!database) return runtime;
  const projected = {
    DB_SERVER: database.server, DB_NAME: database.name, DB_USER: database.user,
    DB_ENCRYPT: database.encrypt, DB_TRUST_SERVER_CERTIFICATE: database.trustServerCertificate
  };
  const result = {...runtime};
  for (const [key, value] of Object.entries(projected)) {
    if (env[key] === undefined && value !== undefined) result[key] = String(value);
  }
  return result;
}

function portalEnvironment(settings, env = process.env) {
  const portal = settings.portal;
  if (!portal) return env;
  const merged = {...env};
  const options = {
    PORTAL_DEPLOYMENT_TARGET: portal.target,
    PORTAL_DB_USER: portal.databaseUser,
    PORTAL_DEPLOYMENT_ID: portal.deploymentId,
    PORTAL_OPERATIONAL_ENABLED: portal.operationalEnabled,
    PORTAL_PRODUCTION_ACTIVATION: portal.productionActivation,
    PORTAL_DB_SERVER: portal.databaseServer,
    PORTAL_DB_NAME: portal.databaseName,
    PORTAL_PORT: portal.internalPort,
    PORTAL_HTTPS_ORIGIN: portal.httpsOrigin,
    PORTAL_LEGACY_ORIGIN: portal.legacyOrigin,
    PORTAL_ASSET_ROOT: portal.assetRoot,
    PORTAL_DB_TLS_CA_FILE: portal.sqlTlsCaFile,
    PORTAL_DB_TLS_SERVER_NAME: portal.sqlTlsServerName
  };
  for (const [name, value] of Object.entries(options)) {
    if (value !== undefined) merged[name] = value === null ? '' : String(value);
  }
  return merged;
}
exports.readAppSettings = readAppSettings;
exports.readDatabaseEnvironment = readDatabaseEnvironment;
exports.portalEnvironment = portalEnvironment;
exports.portalPort = portalPort;
