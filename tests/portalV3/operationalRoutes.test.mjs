import test from 'node:test';
import assert from 'node:assert/strict';
import {operationalRouteAccess as access} from '../../scripts/portalOperationalRoutes.mjs';

test('operational preview denies fixture and public mutation routes, including HEAD on booking status',()=>{
  for(const [method,path,body] of [
    ['POST','/admin/v3/providers/',{value:{transport:'fixture'}}],
    ['POST','/ADMIN/V3/PROVIDERS',{value:{transport:'fixture'}}],
    ['POST','/admin/v3/providers/example/reconcile/'],
    ['POST','/admin/v3/providers/example/rest-pull'],
    ['POST','/admin/v3/availability/events'],
    ['POST','/admin/v3/bookings/web/example/fixture-outcome'],
    ['GET','/admin/v3/partner-trial/access'],
    ['GET','/admin/v3/engagement-fixtures/'],
    ['GET','/partner/v3/trial'],
    ['POST','/v1/sites/example/channels/web/metrics'],
    ['GET','/V1/sites/example/channels/web/bookings/example/'],
    ['HEAD','/v1/sites/example/channels/web/bookings/example']
  ])assert.equal(access(method,path,body),'deny',`${method} ${path}`);
});

test('operational preview protects public readers and leaves authenticated editor routes to the normal write gate',()=>{
  assert.equal(access('GET','/v1/sites/example/channels/web/bootstrap'),'admin');
  assert.equal(access('HEAD','/V1/sites/'),'admin');
  assert.equal(access('POST','/admin/v3/providers',{value:{transport:'rest'}}),'standard');
  assert.equal(access('POST','/admin/v3/service-templates'),'standard');
});
