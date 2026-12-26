import assert from 'node:assert/strict';
import {readFileSync,existsSync,realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {readPortalSecrets} from '../config/environment.cjs';
import {registerStagingLegacyQr} from './wp08StagingLegacyQr.mjs';
import {createStagingLifecycle} from './stagingHostLifecycle.mjs';
import {operationalConfig} from './portalOperationalConfig.mjs';
import {readAppSettings,readDatabaseEnvironment,portalEnvironment} from '../config/appsettings.cjs';
import {operationalRouteAccess} from './portalOperationalRoutes.mjs';

export async function startPortalServer({ operational }) {
  const root=fileURLToPath(new URL('../',import.meta.url));
  let deployment;
  const schemaRehearsal=!operational&&process.env.PORTAL_SCHEMA_REHEARSAL_TEST==='1';
  if(operational) {
    const settings=portalEnvironment(readAppSettings(root),{...process.env,...readPortalSecrets(root)});
    deployment=operationalConfig(settings,root);
    const assetRoot=realpathSync(deployment.assetRoot);
    const physicalConfig=operationalConfig({...settings,PORTAL_ASSET_ROOT:assetRoot},realpathSync(root));
    assert.equal(readFileSync(resolve(assetRoot,'.portal-deployment-id'),'utf8').trim().toLowerCase(),deployment.identity.toLowerCase(),
      'Dedicated asset volume deployment marker mismatch');
    Object.assign(process.env,physicalConfig.environment);
  } else {
    assert.equal(process.env.WP05_STAGING_WRITE,'1','Requires WP05_STAGING_WRITE=1');
    Object.assign(process.env,readDatabaseEnvironment(root));
    // Pin configuration before importing auth and DB modules.
    process.env.PORTAL_ISOLATED_DB_CONFIG='0';
    process.env.DB_CONNECTION_STRING='';
    process.env.DB_NAME=schemaRehearsal?'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL':'MappedIn3DModels_STG';
    process.env.DB_ENCRYPT='true';
    process.env.DB_TRUST_SERVER_CERTIFICATE='true';
  }
  const require=createRequire(new URL('../backend/package.json',import.meta.url));
  const {getDbConnection,sql}=require('./dist/db.js');
  const {assertReleaseStaging,assertPortalReleaseDatabase}=require('./dist/releases/manifestRepository.js');
  const pool=await getDbConnection();
  assert.ok(pool,'Independent portal connection unavailable');
  const assertDatabase=(operational||schemaRehearsal)?assertPortalReleaseDatabase:assertReleaseStaging;
  try {
    if(operational) {
      const {activateOperationalDatabase}=require('./dist/portalV3/databasePolicy.js');
      await activateOperationalDatabase(pool,deployment.identity,deployment.target);
    } else if(schemaRehearsal) {
      const {activateOperationalDatabase}=require('./dist/portalV3/databasePolicy.js');
      await activateOperationalDatabase(pool,process.env.PORTAL_SCHEMA_REHEARSAL_ID,'schema-rehearsal');
    }
    await assertDatabase(pool);
  } catch(error) {await pool.close();throw error;}
  let assetObjectStore;
  const objectRoot=process.env.WP11_ASSET_OBJECT_ROOT;
  if(objectRoot) {
    const {assertAssetObjectSchema}=require('./dist/assets/assetObjectContent.js');
    const {openPersistentAssetStore}=require('./dist/assets/persistentAssetStore.js');
    try {
      await assertAssetObjectSchema(pool);
      assetObjectStore=await openPersistentAssetStore(objectRoot);
    } catch(error) {
      await pool.close();
      throw error;
    }
  }
  const {assertStagingPublicationLeaseSchema}=require('./dist/modelCatalog/stagingPublicationLeaseRepository.js');
  try {await assertStagingPublicationLeaseSchema(pool);} catch(error) {await pool.close();throw error;}
  const v3Enabled=process.env.PORTAL_V3_STAGING==='1';
  const v3Site=process.env.PORTAL_V3_TEST_SITE||'default';
  const partnerTrial=()=>v3Enabled&&process.env.PORTAL_V3_PARTNER_TRIAL==='1';
  const engagementFixtures=()=>v3Enabled&&process.env.PORTAL_V3_ENGAGEMENT_FIXTURES==='1';
  const accountManagement=schemaRehearsal||(operational&&['production','schema-rehearsal'].includes(deployment.target));
  const storeWorkspace=Boolean(v3Enabled&&accountManagement&&(await pool.request().query(`SELECT CASE WHEN
  COL_LENGTH(N'dbo.AdminUsers',N'PlaceAccessRestricted') IS NOT NULL
  AND OBJECT_ID(N'dbo.StoreGroups',N'U') IS NOT NULL
  AND OBJECT_ID(N'dbo.ScopedCampaigns',N'U') IS NOT NULL THEN 1 ELSE 0 END AS ready;`)).recordset[0]?.ready);
  assert.ok(v3Site==='default'||/^fixture-[a-f0-9]{16}$/.test(v3Site),'Invalid staging fixture site');
  let v3Repository;
  if(v3Enabled) {
    const {createPortalV3Repository}=require('./dist/portalV3/repository.js');
    v3Repository=createPortalV3Repository({pool,sql,site:v3Site,assetObjectStore,storeWorkspace});
    try {
      await v3Repository.status();
      if(engagementFixtures()) {
        const {assertEngagementFixtureSchema}=require('./dist/portalV3/engagementRepository.js');
        await assertEngagementFixtureSchema(pool);
      }
    } catch(error) {await pool.close();throw error;}
  }
  const tables=(await pool.request().query(`SELECT COUNT(*) AS n FROM sys.tables WHERE schema_id=SCHEMA_ID(N'dbo')
  AND name IN(N'MapReleases',N'MapReleaseChannels',N'MapReleaseRequests',N'MapReleaseEvents',
    N'MapReleaseReceipts',N'MapReleaseReaders')`)).recordset[0].n;
  assert.equal(tables,6,'Apply the reviewed WP05 migration for the selected database first');
  if(process.env.WP06_STAGING_ENABLED==='1') {
    const contentTables=(await pool.request().query(`SELECT COUNT(*) AS n FROM sys.tables
    WHERE schema_id=SCHEMA_ID(N'dbo') AND name IN(N'PlaceContentOverrides',N'PlaceContentAudit')`)).recordset[0].n;
    if(contentTables!==2) {
      await pool.close();
      throw new Error('Place content schema missing. Apply the reviewed WP06 content migration for the selected database. No migration was run automatically.');
    }
    const profile=(await pool.request().query(`SELECT CASE WHEN
    OBJECT_ID(N'dbo.PlaceProfiles',N'U') IS NOT NULL
    AND OBJECT_ID(N'dbo.PlaceProfileAudit',N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.PlaceContentOverrides',N'ExtendedJson') IS NOT NULL THEN 1 ELSE 0 END AS ready`)).recordset[0];
    if(profile?.ready!==1) {
      await pool.close();
      throw new Error('Place profile schema missing. Apply the reviewed WP06 profile migration for the selected database. No migration was run automatically.');
    }
  }
  const {registerAuthRoutes,requireAdmin,configureOperatorAccess}=require('./dist/auth/index.js');
  const {canAccessPortal,scopedInitialData}=require('./dist/auth/portalPermissions.js');
  if(accountManagement) {
    try {
      const accountSchema=(await pool.request().query(`SELECT COL_LENGTH(N'dbo.AdminUsers',N'PermissionsJson') AS bytes,
      OBJECT_ID(N'dbo.AdminUserPermissionAudit',N'U') AS permissionAudit,
      (SELECT COUNT(*) FROM sys.check_constraints WHERE name=N'CK_AdminUsers_Permissions' AND parent_object_id=OBJECT_ID(N'dbo.AdminUsers') AND is_disabled=0 AND is_not_trusted=0) AS trusted`)).recordset[0];
      assert.equal(accountSchema.bytes,8000,'Apply the reviewed account permissions migration first');
      assert.equal(accountSchema.trusted,1,'Account permissions constraint missing or untrusted');
      assert.ok(accountSchema.permissionAudit,'Apply the reviewed account permission audit migration first');
      configureOperatorAccess(canAccessPortal);
    } catch(error) {await pool.close();throw error;}
  }
  if(process.argv.includes('--check')) {console.log(operational?`Portal ${deployment.target} configuration PASS`:'WP05 isolated staging configuration PASS');await pool.close();process.exit(0);}
  const port=operational?deployment.port:Number(process.env.WP05_PORT||3005);
  assert.ok(Number.isInteger(port)&&port>=1024&&port<=65535&&![3000,3002].includes(port),'Choose a separate WP05_PORT (default 3005)');
  assert.ok(existsSync(resolve(root,'dist/main/html/admin.html')),'Build frontend first');
  const express=require('express'),app=express();
  if(operational) {
    app.disable('x-powered-by');
    app.set('trust proxy','loopback');
    app.use((req,res,next)=>{
      if(['/livez','/healthz','/readyz'].includes(req.path))return next();
      if(!req.secure||`${req.protocol}://${req.get('host')}`!==deployment.origin)
        return res.status(403).json({code:'HTTPS_ORIGIN_REQUIRED'});
      res.setHeader('Strict-Transport-Security','max-age=31536000');
      return next();
    });
  }
  const wp19ExecutionEnabled=()=>process.env.WP19_STAGING_EXECUTION==='1';
  const wp19SchedulerEnabled=()=>wp19ExecutionEnabled()&&process.env.WP19_STAGING_SCHEDULER==='1';
  const {registerReleaseRoutes,startReleaseOutbox}=require('./dist/releases/releaseRoutes.js');
  const {registerWp19ReleaseRoutes}=require('./dist/releases/wp19ReleaseRoutes.js');
  const {startWp19Scheduler}=require('./dist/releases/wp19Scheduler.js');
  const {registerPlaceInventoryRoutes}=require('./dist/places/placeRoutes.js');
  const {registerPlaceContentRoutes}=require('./dist/places/placeContentRoutes.js');
  const {registerPlaceProfileReportRoutes}=require('./dist/places/placeProfileReport.js');
  const {registerPlaceProfileRegistryRoutes}=require('./dist/places/placeProfileRegistryRoutes.js');
  const {registerPlaceContentWorkflowRoutes}=require('./dist/places/placeContentWorkflow.js');
  const {registerPlaceImpactRoutes}=require('./dist/mapping/placeImpact.js');
  const {registerFloorPlanningRoutes}=require('./dist/floors/floorPlanningRoutes.js');
  const {registerCategoryPlanningRoutes}=require('./dist/categories/categoryPlanningRoutes.js');
  const {registerAssetLibraryRoutes}=require('./dist/assets/assetLibraryRoutes.js');
  const {registerModelCatalogRoutes}=require('./dist/modelCatalog/modelCatalogRoutes.js');
  const {registerModelTemplatesRoutes}=require('./dist/modelCatalog/modelTemplatesRoutes.js');
  const {registerModelAssetRoutes}=require('./dist/modelCatalog/modelAssetRoutes.js');
  const {registerStagingPublicationRoutes}=require('./dist/modelCatalog/stagingPublicationRoutes.js');
  const {registerStagingPublicationLeaseRoutes}=require('./dist/modelCatalog/stagingPublicationLeaseRoutes.js');
  const {registerRuntimeConfigRoutes}=require('./dist/runtimeConfig/runtimeConfigRoutes.js');
  const {registerProviderProbePlanRoutes}=require('./dist/providers/providerProbeRoutes.js');
  const {registerFlightNormalizationPreviewRoutes}=require('./dist/flightNormalization/flightNormalizationPreviewRoutes.js');
  const {getPublishedPlace,resolveLegacyMappedin,listPublishedFloors}=require('./dist/places/placeRepository.js');
  const {getInitialData}=require('./dist/initDataRepository.js');
  const {getAllModels}=require('./dist/modelRepository.js');
  const {listKioskDevices,getKioskConfig}=require('./dist/kiosks/kioskRepository.js');
  const {toPublicKioskConfig,registerKioskRoutes}=require('./dist/kiosks/kioskRoutes.js');
  const kioskWrites=operational&&['production','rehearsal'].includes(deployment.target);
  const {normalizeKioskId}=require('./dist/kiosks/kioskValidation.js');
  const {getAdminLocation}=require('./dist/locations/locationRepository.js');
  const {projectPlaceContent,hashPlaceContent,validateContentChanges}=require('./dist/places/placeContentModel.js');
  registerFlightNormalizationPreviewRoutes(app,{requireAdmin,enabled:()=>process.env.WP15_STAGING_ENABLED==='1'&&
    process.env.NODE_ENV!=='production'});
  // Profile validator caps stored extended JSON at 1 MiB; the request envelope
  // also carries sparse legacy values and registry/context metadata.
  const parsePortalJson=express.json({limit:'2mb'});
  // Asset uploads have their own size limit and authenticate before parsing the image body.
  app.use((req,res,next)=>req.method==='POST'&&['/api/admin/asset-library/upload','/api/admin/model-assets/upload'].includes(req.path)
    ?next():parsePortalJson(req,res,next));
  app.use('/api',(req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    if(operational) {
      // Do not expose public write paths or fixture controls in the operational
      // preview, including direct API requests that bypass the frontend.
      const access=operationalRouteAccess(req.method,req.path,req.body);
      if(access==='deny')
        return res.status(403).json({code:'OPERATIONAL_PREVIEW_ONLY',error:'Chức năng thử nghiệm hoặc tích hợp trực tiếp chưa được bật.'});
      if(access==='admin')return requireAdmin(req,res,next);
    }
    if(req.method==='GET') return next();
    const allowed=req.method==='POST'&&(/^\/auth\/(login|logout|change-password)$/.test(req.path)
      ||/^\/admin\/releases(?:\/[0-9a-f-]+\/(publish|rollback|place-history(?:\/preview)?|place-candidate(?:\/rollback)?))?$/i.test(req.path)
      ||/^\/admin\/(?:floor|category)-planning\/(preview|apply)$/.test(req.path)
      ||req.path==='/admin/asset-library/upload'||req.path==='/admin/model-assets/upload'
      ||/^\/admin\/runtime-config\/(?:preview|hierarchy\/(?:preview|published-preview))$/.test(req.path)
      ||/^\/admin\/staging-publications\/(preview|apply)$/.test(req.path)
      ||/^\/admin\/staging-publications\/retention-leases(?:\/[0-9a-f-]+\/renew)?$/i.test(req.path)
      ||/^\/admin\/runtime-config\/draft\/(preview|apply)$/.test(req.path)
      ||/^\/admin\/model-templates\/(preview|apply)$/.test(req.path)
      ||/^\/admin\/asset-library\/[0-9a-f-]+\/revisions\/[1-9][0-9]*\/(review|derive-thumbnail)$/i.test(req.path));
    const modelReview=req.method==='POST'&&/^\/admin\/model-assets\/[0-9a-f-]+\/revisions\/[1-9][0-9]*\/review$/i.test(req.path);
    const contentEdit=process.env.WP06_STAGING_ENABLED==='1'&&req.method==='PATCH'
      &&/^\/admin\/places\/[0-9a-f-]+\/content$/i.test(req.path);
    const profileEdit=process.env.WP06_STAGING_ENABLED==='1'&&(
      req.method==='PUT'&&req.path==='/admin/place-profile-registry'
      ||req.method==='POST'&&(/^\/admin\/places\/[0-9a-f-]+\/content\/reconcile\/(preview|apply)$/i.test(req.path)
        ||/^\/admin\/places\/content\/batch\/(preview|apply)$/.test(req.path)));
    const providerPlan=process.env.WP14_STAGING_ENABLED==='1'&&req.method==='POST'
      &&req.path==='/admin/providers/probe-plan';
    const releaseWorkflow=wp19ExecutionEnabled()&&req.method==='POST'
      &&/^\/admin\/releases\/(?:[0-9a-f-]+\/approval|approvals\/[0-9a-f-]+\/(?:schedule|run))$/i.test(req.path);
    const v3Edit=v3Enabled&&req.method==='POST'&&/^\/admin\/v3\/(?:entities\/(?:place|partner|campaign|service)|place-import\/(?:preview|apply)|place-proposals(?:\/[0-9a-f-]+\/(?:approve|reject|request-changes|apply))?|providers(?:\/mapping\/(?:preview|apply)|\/[A-Za-z0-9][A-Za-z0-9_.-]{0,159}\/(?:reconcile|rest-pull))?|availability\/events|settings\/(?:web|kiosk|mobile)|releases(?:\/[0-9a-f-]+\/(?:approve|publish|schedule))?|campaigns\/[0-9a-f-]+\/suppression)$/.test(req.path);
    const fixtureWrite=req.method==='POST'&&(
      (v3Enabled&&/^\/admin\/v3\/(?:bookings\/(?:web|kiosk|mobile)\/[0-9a-f-]{36}\/fixture-outcome|service-templates(?:\/(?:preview|[0-9a-f-]{36}(?:\/(?:archive|use))?))?)$/.test(req.path))
      ||(partnerTrial()&&(/^\/admin\/v3\/partner-trial\/(?:access(?:\/[0-9a-f-]{36}\/revoke)?|proposals\/[0-9a-f-]{36}\/(?:approve|reject|request-changes|schedule|apply))$/.test(req.path)
        ||/^\/partner\/v3\/trial\/proposals(?:\/[0-9a-f-]{36}\/resubmit)?$/.test(req.path)))
      ||(engagementFixtures()&&/^\/admin\/v3\/engagement-fixtures\/(?:fixture-lounge\/lounge-access|fixture-shuttle\/shuttle-access)\/subjects(?:\/[0-9a-f-]{36}\/(?:membership|preferences|delete|campaigns(?:\/[0-9a-f-]{36}\/deliver)?))?$/.test(req.path)));
    const metricPost=v3Enabled&&req.method==='POST'&&/^\/v1\/sites\/[a-z0-9-]+\/channels\/(?:web|kiosk|mobile)\/metrics$/.test(req.path);
    const bookingPost=v3Enabled&&req.method==='POST'&&/^\/v1\/sites\/[a-z0-9-]+\/channels\/(?:web|kiosk|mobile)\/bookings(?:\/[0-9a-f-]+\/cancel)?$/.test(req.path);
    const legendWrite=operational&&['production','rehearsal'].includes(deployment.target)&&req.method==='PUT'&&req.path==='/admin/map-legend';
    const kioskWrite=kioskWrites&&(req.method==='PUT'&&req.path==='/admin/map-shortcuts' || req.method==='PUT'&&/^\/admin\/kiosks\/[A-Za-z0-9_-]+$/.test(req.path)
      ||req.method==='PATCH'&&/^\/admin\/kiosks\/[A-Za-z0-9_-]+\/active$/.test(req.path));
    const accountWrite=accountManagement&&req.method==='POST'&&/^\/auth\/users(?:\/[1-9][0-9]*(?:\/reset-password)?)?$/.test(req.path);
    const storeWrite=storeWorkspace&&req.method==='POST'&&/^\/admin\/v3\/(?:store-access\/(?:groups|accounts\/[1-9][0-9]*)|store-workspace\/(?:places\/[0-9a-f-]{36}|campaigns(?:\/[0-9a-f-]{36}\/review)?))$/i.test(req.path);
    if(allowed||accountWrite||storeWrite||modelReview||contentEdit||profileEdit||providerPlan||releaseWorkflow||v3Edit||fixtureWrite||metricPost||bookingPost||legendWrite||kioskWrite) return next();
    return res.status(405).json({code:'STAGING_CONTENT_ONLY',error:'Thao tác này chưa được cấp phép trong Portal quản trị.'});
  });
  registerAuthRoutes(app);
  if(v3Enabled) {
    const {registerPortalV3Api}=require('./dist/portalV3/registration.js');
    registerPortalV3Api(app,{pool,sql,site:v3Site,repository:v3Repository,assetObjectStore,requireAdmin,partnerTrial,engagementFixtures,storeWorkspace});
  }
  const dependencies={requireAdmin,getDbConnection:async()=>pool,sql,enabled:()=>true};
  const assetDependencies={...dependencies,assetObjectStore};
  registerWp19ReleaseRoutes(app,{...dependencies,wp19ExecutionEnabled});
  registerReleaseRoutes(app,dependencies);
  registerFloorPlanningRoutes(app,dependencies);
  registerCategoryPlanningRoutes(app,dependencies);
  registerAssetLibraryRoutes(app,assetDependencies);
  registerModelCatalogRoutes(app,dependencies);
  registerModelTemplatesRoutes(app,dependencies);
  registerModelAssetRoutes(app,assetDependencies);
  registerStagingPublicationRoutes(app,assetDependencies);
  registerStagingPublicationLeaseRoutes(app,dependencies);
  registerRuntimeConfigRoutes(app,dependencies);
  registerProviderProbePlanRoutes(app,{requireAdmin,enabled:()=>process.env.WP14_STAGING_ENABLED==='1'});
  registerPlaceInventoryRoutes(app,dependencies);
  registerPlaceContentRoutes(app,{...dependencies,enabled:()=>process.env.WP06_STAGING_ENABLED==='1'});
  registerPlaceProfileReportRoutes(app,{...dependencies,enabled:()=>process.env.WP06_STAGING_ENABLED==='1'});
  registerPlaceProfileRegistryRoutes(app,{...dependencies,enabled:()=>process.env.WP06_STAGING_ENABLED==='1'});
  registerPlaceContentWorkflowRoutes(app,{...dependencies,enabled:()=>process.env.WP06_STAGING_ENABLED==='1'});
  registerPlaceImpactRoutes(app,{...dependencies,enabled:()=>process.env.WP06_STAGING_ENABLED==='1'});
  const read=work=>async(req,res)=>{
    try {await assertDatabase(pool);res.json(await work(req));}
    catch(error) {res.status(error.status||500).json({code:error.code||'STAGING_READ_FAILED',error:error.status?error.message:'Unable to read staging data'});}
  };
  const versionedLocationWrites=()=>process.env.WP06_STAGING_ENABLED==='1';
  app.get('/api/init-data',requireAdmin,read(async req=>{
    const data=await getInitialData(pool);
    const operator=req.adminAccount?.role==='operator';
    const permissions=req.adminAccount?.placeRestricted?[]:req.adminAccount?.permissions??[];
    if(versionedLocationWrites()&&(!operator||permissions.includes('locations:view'))) {
      // Project only current, non-drifted drafts onto the canonical list; source rows stay intact.
      const rows=(await pool.request().query(`SELECT a.AreaListID,a.MappedinID,a.VN,a.EN,a.ZH,a.JA,a.KO,
      i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
      i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO,i.Phone,i.OpeningHours,
      o.BaseContentHash,o.OverridesJson
      FROM dbo.PlaceContentOverrides o JOIN dbo.PlaceRegistry p ON p.PlaceId=o.PlaceId AND p.Lifecycle=N'published'
      JOIN dbo.GeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.SourceArtifactId=o.SourceArtifactId AND g.IsCurrent=1 AND g.VersionNo=1 AND g.ReleaseState=N'published'
      JOIN dbo.MapSources s ON s.SourceArtifactId=o.SourceArtifactId AND s.SourceKey=N'legacy-import:v1' AND s.IsPublished=1
      JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
      WHERE (SELECT COUNT(*) FROM dbo.AreaInformation x WHERE x.AreaListID=a.AreaListID)<=1`)).recordset;
      for(const row of rows) {
        const location=data.locations[row.MappedinID?.trim()];
        if(!location||location.id!==row.AreaListID) continue;
        try {
          if(hashPlaceContent(projectPlaceContent(row))!==row.BaseContentHash) continue;
          const draft=JSON.parse(row.OverridesJson);
          if(!Object.keys(draft).length) continue;
          const changes=validateContentChanges(draft);
          for(const lang of ['vn','en','zh','ja','ko']) {
            const key=lang.toUpperCase();
            if(Object.hasOwn(changes,key)) {
              location.names[lang]=changes[key];
              if(lang==='vn') location.names.vi=changes[key];
            }
          }
        } catch { /* Invalid or drifted drafts are handled by the Place editor. */ }
      }
    }
    return {...(operator?scopedInitialData(data,permissions):data),portalCapabilities:{legacyLocationWrites:false,versionedLocationWrites:versionedLocationWrites()&&(!operator||permissions.includes('places:edit')),stagingWorkflows:true,
      environment:operational?(deployment.target==='independent'?'operational':deployment.target):'staging',
      storeWorkspace,
      kioskWrites:kioskWrites&&(!operator||permissions.includes('kiosks:create')||permissions.includes('kiosks:edit')),
      legacyMapOrigin:operational&&!operator?deployment.legacyOrigin:null,
      ...(v3Enabled?{portalV3:{siteId:v3Site,partnerTrial:partnerTrial(),engagementFixtures:engagementFixtures(),fixtures:!operational}}:{})}};
  }));
  app.get('/api/models',requireAdmin,read(()=>getAllModels(pool)));
  require('./dist/mapLegend.js').registerLegendRoutes(app,requireAdmin,true,operational&&['production','rehearsal'].includes(deployment.target));
  require('./dist/kiosks/shortcutRoutes.js').registerShortcutRoutes(app,requireAdmin,true,kioskWrites);
  if(kioskWrites)registerKioskRoutes(app,{requireAdmin,publicConfigRequiresAdmin:true});
  else app.get('/api/admin/kiosks',requireAdmin,read(()=>listKioskDevices()));
  app.get('/api/admin/places/resolve-legacy/:mappedinId',requireAdmin,read(req=>resolveLegacyMappedin(pool,sql,req.params.mappedinId,req.query.sourceKey)));
  app.get('/api/admin/places/:placeId',requireAdmin,read(req=>getPublishedPlace(pool,sql,req.params.placeId,req.query.sourceKey)));
  app.get('/api/admin/floors',requireAdmin,read(req=>listPublishedFloors(pool,sql,req.query.sourceKey)));
  app.get('/api/admin/locations/:mappedinId',requireAdmin,read(async req=>{
    const location=await getAdminLocation(pool,sql,req.params.mappedinId,{selectCanonical:true});
    if(!versionedLocationWrites()) return location;
    const matches=(await pool.request().input('areaId',sql.Int,location.id).query(`
    SELECT p.PlaceId FROM dbo.PlaceRegistry p
    JOIN dbo.GeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1 AND g.VersionNo=1 AND g.ReleaseState=N'published'
    JOIN dbo.MapSources s ON s.SourceArtifactId=g.SourceArtifactId AND s.SourceKey=N'legacy-import:v1' AND s.IsPublished=1
    WHERE p.LegacyAreaListID=@areaId AND p.Lifecycle=N'published'`)).recordset;
    return {...location,placeId:matches.length===1?matches[0].PlaceId.toLowerCase():null};
  }));
  const lifecycle=createStagingLifecycle({checkDependencies:async()=>{
    await assertDatabase(pool);
    await assetObjectStore?.checkReady?.();
    if(operational)await v3Repository.status();
  }});
  app.get('/livez',(_req,res)=>res.set('Cache-Control','no-store').json({status:'alive'}));
  app.get(['/healthz','/readyz'],async(_req,res)=>{
    const ready=await lifecycle.ready();
    res.set('Cache-Control','no-store').status(ready?200:503).json({
      status:ready?'ready':'not-ready',database:operational?deployment.database:process.env.DB_NAME,mode:operational?(deployment.target==='independent'?'operational-internal-preview':`operational-${deployment.target}`):'staging-content-only',
      placeContentEditing:process.env.WP06_STAGING_ENABLED==='1',legacyWrites:false,publicRuntime:false,
      assetStorage:assetObjectStore?'persistent-volume':'sql-inline',
      storeWorkspace,
      ...(v3Enabled?{portalV3:true,portalV3Site:v3Site,partnerTrial:partnerTrial(),engagementFixtures:engagementFixtures()}:{}),
      providerPlan:process.env.WP14_STAGING_ENABLED==='1',
      flightNormalization:process.env.WP15_STAGING_ENABLED==='1'&&process.env.NODE_ENV!=='production',
      releaseApprovalExecution:wp19ExecutionEnabled(),releaseScheduler:wp19SchedulerEnabled()});
  });
  app.get('/admin/map',(req,res)=>res.status(409).type('html').send('<p>Portal này chỉ quản lý bản phát hành nội dung.</p><a href="/admin/releases">Bản phát hành nội bộ</a>'));
  if(!operational)registerStagingLegacyQr(app);
  if(v3Enabled) {
    if(!kioskWrites)app.get('/api/kiosks/:kioskId/config',requireAdmin,async(req,res)=>{
      try {
        const config=await getKioskConfig(normalizeKioskId(req.params.kioskId));
        return config?res.json(toPublicKioskConfig(config)):res.status(404).json({code:'KIOSK_NOT_FOUND',error:'Không tìm thấy kiosk.'});
      } catch {
        return res.status(400).json({code:'KIOSK_CONFIG_UNAVAILABLE',error:'Không đọc được cấu hình kiosk.'});
      }
    });
    const viewer=(_req,res)=>res.sendFile(resolve(root,'dist/main/html/portal-v3.html'));
    if(operational)app.get(['/viewer-v3','/viewer-v3/'],requireAdmin,viewer);
    else app.get(['/viewer-v3','/viewer-v3/'],viewer);
    const mapPreview=(req,res,next)=>{
      if(req.query.portalContent!=='v3')return next();
      return requireAdmin(req,res,()=>res.sendFile(resolve(root,'dist/main/html/index.html')));
    };
    app.get(['/map-v3','/kiosk/:kioskId',/^\/(?:vn|vi|en|zh|ja|ko)\/[^/]+(?:\/directions)?\/?$/i],mapPreview);
  }
  app.use(express.static(resolve(root,'dist')));
  app.use('/icon-category',express.static(resolve(root,'icon-category')));
  app.get(['/admin','/admin/*'],(req,res)=>res.sendFile(resolve(root,'dist/main/html/admin.html')));
  const stopOutbox=startReleaseOutbox({...dependencies,enabled:()=>process.env.WP05_OUTBOX_ENABLED!=='0'});
  const stopScheduler=startWp19Scheduler({...dependencies,enabled:wp19SchedulerEnabled});
  let runningV3;
  const v3Timer=!operational&&v3Enabled&&v3Site==='default'&&setInterval(()=>{
    if(!runningV3) runningV3=v3Repository.runDue().catch(error=>console.error('Portal V3 schedule check failed',error.code??'internal'))
      .finally(()=>{runningV3=undefined;});
  },15000);
  v3Timer?.unref?.();
  let runningMetrics;
  const metricTimer=!operational&&v3Enabled&&v3Site==='default'&&setInterval(()=>{
    if(!runningMetrics) runningMetrics=Promise.all([v3Repository.pruneMetrics(),v3Repository.pruneBookingIntents(new Date())]).catch(error=>console.error('Portal V3 retention failed',error.code??'internal'))
      .finally(()=>{runningMetrics=undefined;});
  },3600000);
  metricTimer?.unref?.();
  const stopWorker=async()=>{if(v3Timer) clearInterval(v3Timer);if(metricTimer) clearInterval(metricTimer);
    await Promise.all([stopOutbox(),stopScheduler(),runningV3,runningMetrics]);};
  // 127.0.0.2 is loopback and uses same-origin /api in the existing portal config.
  // localhost/127.0.0.1 intentionally point at the legacy dev API on port 3002.
  const server=app.listen(port,'127.0.0.2',()=>console.log(operational
    ?`Portal ${deployment.target}: ${deployment.origin}/admin`
    :`WP05 staging portal: http://127.0.0.2:${port}/admin/releases`));
  function stop() {
    void lifecycle.stop({
      stopHttp:()=>new Promise((done,fail)=>server.close(error=>error?fail(error):done())),
      stopWorker,closeDatabase:()=>pool.close()
    }).catch(()=>{
      console.error('WP05 staging shutdown deadline or cleanup failure.');
      process.exit(1);
    });
  }
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
  if(process.connected) process.on('disconnect',stop);
  server.on('error',async()=>{await stopWorker();await pool.close();console.error('WP05 staging listener failed; existing services were not stopped.');process.exit(1);});
}
