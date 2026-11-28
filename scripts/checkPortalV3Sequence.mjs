import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const args=process.argv.slice(2);
assert.ok(args.length===1||args.length===3&&args[1]==='--through'&&['WP29','WP30','WP42'].includes(args[2]),
    'Use --offline or --staging, optionally followed by --through WP29, WP30 or WP42');
assert.ok(['--offline','--staging'].includes(args[0]),'Explicit test mode required');
const cwd=fileURLToPath(new URL('../',import.meta.url));
const mode=args[0].slice(2);
const through=args[2]??'WP42';
const withServices=through!=='WP29';
const extensions=through==='WP42';
const coreTests=['backend/dist/portalV3/model.test.js',
    'backend/dist/portalV3/openingHours.test.js','backend/dist/portalV3/commerce.test.js','backend/dist/portalV3/search.test.js',
    ...(withServices?['backend/dist/portalV3/services.test.js']:[])];
const domainTests=extensions?readdirSync(new URL('../backend/dist/portalV3/',import.meta.url))
    .filter(file=>file.endsWith('.test.js')).sort().map(file=>`backend/dist/portalV3/${file}`):coreTests;
assert.ok(coreTests.every(test=>domainTests.includes(test)),'Missing compiled core Portal V3 tests');
const browserTests=extensions?readdirSync(new URL('../tests/portalV3/',import.meta.url))
    .filter(file=>file.endsWith('.test.mjs')).sort().map(file=>`tests/portalV3/${file}`):['tests/portalV3/wp24Gallery.test.mjs'];
const groups=[{id:'domain-browser-and-v2-search',target:['--test','--test-reporter=tap',...domainTests,
    ...browserTests,'tests/wayfindingSearchRules.test.mjs'],
    env:{WP24_BROWSER_TEST:'1',WP31_WP32_BROWSER_TEST:'1',WP33_35_BROWSER_TEST:'1',WP36_BROWSER_TEST:'1',WP38_WP40_BROWSER_TEST:'1'}}];
if(mode==='staging') groups.push({id:'isolated-sql-and-browser',target:['tests/portalV3/staging.mjs'],
    env:{PORTAL_V3_STAGING_TEST:'1',PORTAL_V3_SERVICES_TEST:withServices?'1':'0',PORTAL_V3_EXTENSIONS_TEST:extensions?'1':'0'}});
const report={mode,through,scope:extensions?'provider-independent-staging-and-contracts':'core-staging',groups:[],at:new Date().toISOString()};
const requiredStagingEvidence={
    WP23:['identity','legacyWriteGuard','adminBrowserEdit','anonymousWebKiosk','mobileContract',
        ...(extensions?['csvImport','staleImportGuard']:[])],
    WP24:['assetDraftIsolation','v3AssetRetention'],
    WP25:['openingHours'],
    WP26:['partnerPrivacy',...(extensions?['internalHoursProposals']:[])],
    WP27:['campaignScope','scheduledRollback'],
    WP28:['campaignScope'],
    WP29:['search'],
    WP30:['serviceCatalog','standaloneParking','externalBookingLink'],
    WP31:['providerMapping','providerLoopbackRestPull','providerWebhookFixture','providerRabbitMqFixture'],
    WP32:['providerDurableReconcile','providerEventIsolation'],
    WP33:['parkingAvailability','parkingHierarchy'],
    WP34:['hotelDateQuery','hotelLobbyAndAmenities'],
    WP35:['bookingIntent','bookingFixtureOutcome'],
    WP36:['partnerScopeAndRevocation'],
    WP37:['partnerIndependentReview','partnerProposalSchedule','scheduledRollback'],
    WP38:['membershipConsentDeletion'],
    WP39:['consentedMetrics','metricsDedup','metricsDimensions','metricsRetention','metricsAccess','viewerCampaignImpressions'],
    WP40:['simulatedNotificationDelivery'],
    WP41:['servicePresetUi','savedServiceTemplate'],
    WP42:['unifiedNavigation','anonymousWebKiosk','mobileContract','legacyWriteGuard','scheduledRollback',
        'sourceAndStagingFingerprintsUnchanged','buildAndProcessUnchanged','fixturesRemoved']
};
for(const group of groups) {
    const result=spawnSync(process.execPath,group.target,{cwd,env:{...process.env,...group.env},encoding:'utf8',windowsHide:true,
        timeout:240000,maxBuffer:4*1024*1024});
    if(result.stdout) process.stdout.write(result.stdout);
    if(result.stderr) process.stderr.write(result.stderr);
    const summary={id:group.id,exitCode:result.status,status:result.status===0?'passed':'failed'};
    if(group.id==='domain-browser-and-v2-search') {
        const tests=Object.fromEntries([...(result.stdout??'').matchAll(/^# (pass|fail|skipped|todo) (\d+)\r?$/gm)]
            .map(match=>[match[1],Number(match[2])]));
        summary.tests=tests;
        if(!tests.pass||tests.fail!==0||tests.skipped!==0||tests.todo!==0) summary.status='failed';
    }
    if(group.id==='isolated-sql-and-browser'&&result.status===0) {
        const proof=result.stdout.split(/\r?\n/).find(line=>line.startsWith('{"status":"PASS","database":'));
        if(proof) summary.evidence=JSON.parse(proof);
        else summary.status='failed';
    }
    if(result.error) summary.error=result.error.code??'RUN_FAILED';
    report.groups.push(summary);
}
if(mode==='staging') {
    const proof=report.groups.find(group=>group.id==='isolated-sql-and-browser')?.evidence;
    report.workPackages=Object.entries(requiredStagingEvidence).filter(([wp])=>Number(wp.slice(2))<=Number(through.slice(2))).map(([wp,evidence])=>({wp,evidence,
        missing:evidence.filter(key=>proof?.[key]!==true)}));
    report.performanceBaseline=proof?.performanceBaseline??null;
    if(report.workPackages.some(workPackage=>workPackage.missing.length)) process.exitCode=1;
}
const artifacts=new URL('../artifacts/portal-v3/',import.meta.url);
mkdirSync(artifacts,{recursive:true});
writeFileSync(new URL(`wp23-${through.toLowerCase()}-${mode}.json`,artifacts),`${JSON.stringify(report,null,2)}\n`);
if(report.groups.some(group=>group.status!=='passed')) process.exitCode=1;
