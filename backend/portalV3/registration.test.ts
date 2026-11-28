import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {registerPortalV3Api} from './registration';
import {registerPortalV3Routes} from './routes';
import {registerPublicPortalV3} from './publicRuntime';

test('unified V3 registration mounts every API family exactly once without opening SQL', () => {
    const app = express();
    const pool = new Proxy({}, {get() {throw new Error('Registration must not connect to SQL');}}) as any;
    const requireAdmin = (_req, _res, next) => next();
    registerPortalV3Api(app, {pool, sql: {} as any, site:'default', requireAdmin,
        partnerTrial:()=>false, engagementFixtures:()=>false});
    const routes = app._router.stack.filter(layer=>layer.route).map(layer=>
        `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`);
    for (const route of [
        'GET /api/admin/v3/places', 'POST /api/admin/v3/providers',
        'POST /api/admin/v3/providers/:key/rest-pull', 'GET /api/admin/v3/bookings/:channel',
        'POST /api/v1/sites/:siteId/channels/:channel/bookings',
        'GET /api/admin/v3/partner-trial/access', 'GET /api/admin/v3/service-templates',
        'GET /api/v1/sites/:siteId/channels/:channel/bootstrap', 'GET /api/admin/v3/metrics'
    ]) assert.equal(routes.filter(value=>value===route).length,1,route);
    assert.equal(new Set(routes).size,routes.length);
});


test('public V3 reader exposes content GET routes without admin, bookings or metrics', () => {
    const app = express();
    const repository = new Proxy({}, {get() {throw new Error('Registration must not query content');}}) as any;
    registerPortalV3Routes(app, {repository, site:'default', publicReadOnly:true, storeWorkspace:true,
        requireAdmin:(_req,res)=>{res.sendStatus(403);}});
    const routes = app._router.stack.filter(layer=>layer.route).map(layer=>layer.route);
    assert.ok(routes.some(route=>route.path.endsWith('/bootstrap')));
    assert.ok(routes.some(route=>route.path.endsWith('/campaigns')));
    assert.ok(routes.some(route=>route.path.endsWith('/places/:id')));
    for (const route of routes) {
        assert.deepEqual(Object.keys(route.methods), ['get']);
        assert.ok(route.path.startsWith('/api/v1/'));
        assert.ok(!route.path.includes('/bookings') && !route.path.includes('/metrics'));
    }
});

test('public runtime is opt-in and requires a valid deployment identity', () => {
    const dependencies = {getDbConnection:async()=>{throw Error('Must not connect');},sql:{} as any};
    const app = express();
    assert.doesNotThrow(()=>registerPublicPortalV3(app,{...dependencies,env:{}}));
    assert.throws(()=>registerPublicPortalV3(app,{...dependencies,env:{PORTAL_PUBLIC_V3_ENABLED:'1'}}));
    assert.throws(()=>registerPublicPortalV3(app,{...dependencies,env:{PORTAL_PUBLIC_V3_ENABLED:'1',PORTAL_PUBLIC_DEPLOYMENT_ID:'invalid'}}));
});
