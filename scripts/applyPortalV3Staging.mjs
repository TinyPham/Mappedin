import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {connectStaging} from './wp05StagingSupport.mjs';

const args=process.argv.slice(2);
assert.ok(args[0]==='--apply'&&(args.length===1||args.length===2&&args[1]==='--verify-idempotency'),
    'Usage: node scripts/applyPortalV3Staging.mjs --apply [--verify-idempotency]');
const patches=[
    '20261125_wp23_portal_v3.sql',
    '20261125_wp30_portal_service_catalog.sql',
    '20261125_wp31_wp39_portal_v3.sql',
    '20261125_wp31_provider_registry.sql',
    '20261126_wp32_provider_fixture_jobs.sql',
    '20261125_wp35_booking_intents.sql',
    '20261126_wp36_partner.sql',
    '20261126_wp38_wp40_engagement_fixtures.sql',
    '20261126_wp39_metric_dimensions.sql',
    '20261126_wp41_service_templates.sql',
];
const scripts=await Promise.all(patches.map(name=>readFile(new URL(`../database/patches/${name}`,import.meta.url),'utf8')));
const pool=await connectStaging();
try {
    const passes=args.includes('--verify-idempotency')?2:1;
    for(let pass=1;pass<=passes;pass++) {
        for(const [index,script] of scripts.entries()) {
            try {await pool.request().batch(script);}
            catch(error) {throw new Error(`MappedIn3DModels_STG migration ${patches[index]} failed`,{cause:error});}
            console.log(`MappedIn3DModels_STG · ${patches[index]} · ${pass}/${passes}`);
        }
    }
} finally {
    await pool.close();
}
