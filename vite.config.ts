
import { defineConfig } from 'vite';
import { resolve } from 'path';
import { createRootEntryRewritePlugin } from './src/config/viteRootEntry.mjs';

import { readAppSettings } from './config/appsettings.cjs';
import { readProjectEnvironment } from './config/environment.cjs';

if (process.env.EMAP_ENV_FILE) {
    const environment = readProjectEnvironment(__dirname);
    // Explicit profiles select browser settings too. Only public build variables are passed to Vite.
    for (const name of ['VITE_TOMTOM_API_KEY', 'VITE_PORTAL_V3_PUBLIC']) {
        process.env[name] = environment[name] ?? '';
    }
}

const {web} = readAppSettings(__dirname);
const useMapProxy = web?.backendPort !== undefined;
const backend = `http://127.0.0.1:${web?.backendPort ?? 3002}`;

export default defineConfig({
    base: './',
    define: { __EMAP_MAP_SAME_ORIGIN__: JSON.stringify(useMapProxy) },
    plugins: [createRootEntryRewritePlugin()],
    build: {
        rollupOptions: {
            input: {
                main: resolve(__dirname, 'main/html/index.html'),
                admin: resolve(__dirname, 'main/html/admin.html'),
                'portal-v3': resolve(__dirname, 'main/html/portal-v3.html')
            }
        }
    },
    server: {
        port: web?.devPort ?? 3000,
        strictPort: web?.devPort !== undefined,
        fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', 'appsettings*.json'] },
        host: true,
        proxy: {
            '/api': backend,
            ...(useMapProxy ? {
                '/Model3D': {
                    target: backend,
                    // Vite must transform imported local assets into JS modules.
                    // Runtime model downloads still use the configured backend.
                    bypass: (request) => new URL(request.url ?? '/', 'http://localhost').searchParams.has('import')
                        ? request.url : undefined
                },
                '/uploads': backend,
                '/icon-category': backend
            } : {})
        },
        open: '/'
    }
});
