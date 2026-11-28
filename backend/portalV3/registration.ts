import type {Application,RequestHandler} from 'express';
import type sql from 'mssql';
import type {AssetObjectStore} from '../assets/persistentAssetStore';
import {createPortalV3Repository} from './repository';
import {registerPortalV3Routes} from './routes';
import {createProviderRepository} from './providerRepository';
import {registerProviderRoutes} from './providerRoutes';
import {createBookingRepository} from './bookingRepository';
import {registerBookingRoutes} from './bookingRoutes';
import {createPartnerRepository} from './partnerRepository';
import {registerPartnerRoutes} from './partnerRoutes';
import {createEngagementStore} from './engagementRepository';
import {createEngagementService} from './engagementFixtures';
import {registerEngagementRoutes} from './engagementRoutes';
import {createServiceTemplateRepository} from './serviceTemplateRepository';
import {registerServiceTemplateRoutes} from './serviceTemplateRoutes';
import {registerStoreAccessRoutes} from '../auth/storeAccess';

type Options = {
    pool: sql.ConnectionPool;
    sql: typeof import('mssql');
    site: string;
    requireAdmin: RequestHandler;
    assetObjectStore?: AssetObjectStore;
    repository?: ReturnType<typeof createPortalV3Repository>;
    partnerTrial: () => boolean;
    engagementFixtures: () => boolean;
    storeWorkspace?: boolean;
};

export function registerPortalV3Api(app: Application, options: Options) {
    const {pool, sql, site, requireAdmin, assetObjectStore, partnerTrial, engagementFixtures,storeWorkspace} = options;
    const repository = options.repository ?? createPortalV3Repository({pool, sql, site, assetObjectStore,storeWorkspace});
    const enabled = () => true;
    registerPortalV3Routes(app, {repository, requireAdmin, site,storeWorkspace});
    if(storeWorkspace) registerStoreAccessRoutes(app,{pool,sql,requireAdmin});
    registerProviderRoutes(app, {providerRepository: createProviderRepository({pool, sql, site}), requireAdmin});
    registerBookingRoutes(app, {repository: createBookingRepository({pool, sql, site}), requireAdmin, site});
    registerPartnerRoutes(app, {repository: createPartnerRepository({pool, sql, site, enabled: partnerTrial}), requireAdmin, enabled: partnerTrial});
    registerEngagementRoutes(app, {service: createEngagementService({site, store: createEngagementStore({pool, sql, enabled: engagementFixtures})}),
        requireAdmin, enabled: engagementFixtures});
    registerServiceTemplateRoutes(app, {repository: createServiceTemplateRepository({pool, sql, site, enabled}), requireAdmin, enabled});
    return repository;
}
