import path from 'node:path';

interface FlightDatabase {
    database?: string;
    schema?: string;
}

interface MapAppSettings {
    database?: {server?: string; name?: string; user?: string; encrypt?: boolean; trustServerCertificate?: boolean};
    auth?: {adminUsername?: string};
    flights?: {
        source?: 'acisplth' | 'legacy' | 'remote';
        acis?: FlightDatabase;
        legacy?: FlightDatabase;
        remote?: {url?: string};
    };
    web?: {backendPort?: number; host?: string; allowedOrigins?: string[]; syncCatalogOnStartup?: boolean};
}

const backendParent = path.resolve(__dirname, '..');
const projectRoot = path.resolve(backendParent, path.basename(backendParent) === 'dist' ? '../..' : '..');
export let mapAppSettings: MapAppSettings = {};

export function loadMapEnvironment() {
    const {readDatabaseEnvironment} = require(path.join(projectRoot, 'config', 'appsettings.cjs'));
    const environment: NodeJS.ProcessEnv = readDatabaseEnvironment(projectRoot);
    for (const [name, value] of Object.entries(environment)) {
        if (value !== undefined && process.env[name] === undefined) process.env[name] = value;
    }
}

// The public map entry point populates optional map overrides. Database tools
// can load env without applying the map's overrides to their pinned target.
export function initializeMapAppSettings() {
    const {readAppSettings} = require(path.join(projectRoot, 'config', 'appsettings.cjs'));
    mapAppSettings = readAppSettings(projectRoot);
    loadMapEnvironment();
}
