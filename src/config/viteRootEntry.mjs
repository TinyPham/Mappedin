import { resolvePortalRoute } from '../admin/portalRoutes.js';

export const MAIN_HTML_PATH = '/main/html/index.html';
export const ADMIN_HTML_PATH = '/main/html/admin.html';
const MAP_ROUTE_PATTERN = /^\/(?:vn|en|zh|ja|ko)\/[^/]+(?:\/directions)?\/?$/i;
const KIOSK_ROUTE_PATTERN = /^\/kiosk\/[A-Z0-9_-]+\/?$/i;

export function isAdminMapPath(pathname) {
  return typeof pathname === 'string' && /^\/admin\/map\/?$/i.test(pathname);
}

export function isAdminPortalPath(pathname) {
  return resolvePortalRoute(pathname)?.kind === 'portal';
}

export function rewriteRootRequestUrl(requestUrl) {
  if (typeof requestUrl !== 'string') return requestUrl;

  const queryIndex = requestUrl.indexOf('?');
  const pathname = queryIndex >= 0 ? requestUrl.slice(0, queryIndex) : requestUrl;
  const query = queryIndex >= 0 ? requestUrl.slice(queryIndex) : '';
  if (isAdminPortalPath(pathname)) return `${ADMIN_HTML_PATH}${query}`;
  if (pathname === '/' || MAP_ROUTE_PATTERN.test(pathname) || isAdminMapPath(pathname) || KIOSK_ROUTE_PATTERN.test(pathname)) {
    return `${MAIN_HTML_PATH}${query}`;
  }
  return requestUrl;
}

function installRootEntryRewrite(server) {
  server.middlewares.use((request, _response, next) => {
    request.url = rewriteRootRequestUrl(request.url);
    next();
  });
}

export function createRootEntryRewritePlugin() {
  return {
    name: 'rewrite-root-to-main-html',
    configureServer: installRootEntryRewrite,
    configurePreviewServer: installRootEntryRewrite
  };
}
