import test from 'node:test';
import assert from 'node:assert/strict';
import {getWayfindingRouteCalculationPolicy as policy} from '../src/navigation/wayfindingRouteTargets.js';
import {formatRouteMetrics, useFastEstimate, refineEstimate} from '../src/navigation/searchRouteMetrics.js';

test('batch smoothing preserves accessible routing and door handling; drawn routes stay detailed',()=>{
 const batch=policy(1,'accessible',true);
 assert.equal(batch.primarySmoothing.__EXPERIMENTAL_METHOD,'rdp');
 assert.equal(batch.accessible,true);
 assert.equal(batch.refineObjectTargets,true);
 assert.equal(policy(1,'accessible').primarySmoothing.__EXPERIMENTAL_METHOD,'dp-optimal');
 assert.equal(policy(1,'standard',true).accessible,false);
 assert.deepEqual(policy(2,'accessible',true),policy(2,'accessible'));
});
test('small queries, exact identifiers and short routes retain full detail',()=>{
 assert.equal(useFastEstimate(74,'WC','WC'),true);
 assert.equal(useFastEstimate(20,'B 25','B25'),false);
 assert.equal(useFastEstimate(4,'Gate','Gate 4'),false);
 assert.equal(refineEstimate(69),true);
 assert.equal(refineEstimate(600),false);
 assert.equal(formatRouteMetrics(425,301,'vn',true),'≈ 425 m · 6 phút');
 assert.equal(formatRouteMetrics(67,48,'vn',false),'67 m · 48 giây');
});
