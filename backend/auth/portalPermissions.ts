import type { Request } from 'express';

export const permissionCatalog = {
    dashboard: ['view'], kiosks: ['view','create','edit'], locations: ['view'],
    places: ['view','create','edit'], categories: ['view','edit'], floors: ['view','edit'],
    assets: ['view','create','edit','approve'], releases: ['view','create','approve'],
    models: ['view','create','edit','approve'], 'runtime-settings': ['view','edit'],
    integrations: ['view','create','edit'], approvals: ['view','create','approve'],
    services: ['view','create','edit','delete'], partners: ['view','create','edit'],
    campaigns: ['view','create','edit'], bookings: ['view']
} as const;
const known = new Set(Object.entries(permissionCatalog).flatMap(([feature,actions])=>actions.map(action=>feature+':'+action)));
export function validatePermissions(input: unknown): string[] {
    if (!Array.isArray(input) || input.some(value=>typeof value!=='string'||!known.has(value)) ||
        new Set(input).size!==input.length ||
        input.some(value=>!value.endsWith(':view')&&!input.includes(value.split(':')[0]+':view')))
        throw new Error('Invalid permissions or missing view permission');
    return [...input];
}

export class PortalWritePermissionError extends Error {
    readonly status = 403;
    readonly code = 'PERMISSION_DENIED';

    constructor() {
        super('Permission denied');
    }
}

export type PortalWriteAuthorizer = (action: 'create' | 'edit') => void;

export function portalWriteAuthorizer(
    request: Request & { adminAccount?: { role?: string; permissions?: unknown } },
    feature: keyof typeof permissionCatalog
): PortalWriteAuthorizer | undefined {
    const account = request.adminAccount;
    if (account?.role !== 'operator') return;

    let permissions: string[];
    try {
        permissions = validatePermissions(account.permissions);
    } catch {
        throw new PortalWritePermissionError();
    }
    return action => {
        if (!permissions.includes(feature + ':view') || !permissions.includes(feature + ':' + action)) {
            throw new PortalWritePermissionError();
        }
    };
}

type Rule = [string,RegExp,string,string[]];
const rules: Rule[] = [];
function rule(method:string,path:string,feature:string,...actions:string[]) {
    rules.push([method,new RegExp('^/api/'+path+'$'),feature,actions]);
}
const item='[a-z0-9_-]+';
const uuid='[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const revision='[1-9][0-9]*';
const channel='(?:web|kiosk|mobile)';
rule('GET','admin/map-shortcuts','kiosks','view');
rule('PUT','admin/map-shortcuts','kiosks','edit');
rule('GET','admin/kiosks(?:/'+item+')?','kiosks','view');
rule('PUT','admin/kiosks/'+item,'kiosks','create','edit');
rule('PATCH','admin/kiosks/'+item+'/active','kiosks','edit');
rule('GET','kiosks/'+item+'/config','kiosks','view');
rule('GET','models','models','view');
rule('GET','admin/locations/'+item,'locations','view');
rule('GET','admin/places(?:/'+item+'(?:/(?:content(?:/reconcile)?|impact|remap-preview))?|/resolve-legacy/'+item+')?','places','view');
rule('PATCH','admin/places/'+item+'/content','places','edit');
rule('POST','admin/places/(?:'+item+'/content/reconcile|content/batch)/(?:preview|apply)','places','edit');
rule('GET','admin/place-profile(?:s/report|-registry)','places','view');
rule('PUT','admin/place-profile-registry','places','edit');
rule('GET','admin/map-legend','floors','view');
rule('PUT','admin/map-legend','floors','edit');
rule('GET','admin/floors','floors','view');
for (const [path,feature] of [['floor-planning','floors'],['category-planning','categories'],['runtime-config','runtime-settings'],['model-templates','models']]) {
    rule('GET','admin/'+path,feature,'view');
    rule('POST','admin/'+path+'/(?:preview|apply)',feature,...(feature==='models'?['create','edit']:['edit']));
}
rule('GET','admin/model-templates/'+item,'models','view');
rule('GET','admin/runtime-config/draft','runtime-settings','view');
rule('POST','admin/runtime-config/(?:draft/(?:preview|apply)|hierarchy/(?:preview|published-preview))','runtime-settings','edit');
for (const [path,feature] of [['asset-library','assets'],['model-assets','models']]) {
    const prefix='admin/'+path;
    const version=prefix+'/'+item+'/revisions/'+revision;
    rule('GET',prefix+'(?:/'+item+')?',feature,'view');
    rule('GET',version+(feature==='assets'?'/(?:preview|lineage)':'/download'),feature,'view');
    rule('POST',prefix+'/upload',feature,'create','edit');
    rule('POST',version+'/review',feature,'approve');
    if(feature==='assets') rule('POST',version+'/derive-thumbnail',feature,'edit');
}
rule('GET','admin/model-catalog','models','view');
rule('GET','admin/staging-publications(?:/asset-retention-preview|/versions/'+item+'(?:/runtime|/templates/'+item+'|/assets/'+item+'/revisions/'+revision+'/download)?)?','models','view');
rule('POST','admin/staging-publications/preview','models','edit');
rule('POST','admin/staging-publications/apply','models','approve');
rule('GET','admin/staging-publications/retention-leases/'+item,'models','view');
rule('POST','admin/staging-publications/retention-leases(?:/'+item+'/renew)?','models','edit');
rule('GET','admin/(?:v3/)?releases(?:/'+uuid+')?','releases','view');
rule('GET','admin/releases/active','releases','view');
rule('GET','admin/releases/'+uuid+'/(?:legacy-link|place-change-preview|place-history|place-candidate)','releases','view');
rule('POST','admin/releases/'+uuid+'/(?:place-history(?:/preview)?|place-candidate)','releases','create');
rule('POST','admin/releases/'+uuid+'/place-candidate/rollback','releases','approve');
rule('POST','admin/(?:v3/)?releases','releases','create');
rule('POST','admin/(?:v3/)?releases/'+item+'/(?:publish|rollback|approve|schedule)','releases','approve');
rule('GET','admin/releases/(?:audit-export|'+item+'/approval-preview)','approvals','view');
rule('POST','admin/releases/(?:'+item+'/approval|approvals/'+item+'/(?:schedule|run))','approvals','approve');
rule('GET','admin/v3/metrics','dashboard','view');
rule('GET','admin/v3/places(?:/'+item+')?','places','view');
rule('POST','admin/v3/place-import/(?:preview|apply)','places','create','edit');
for (const [kind,feature] of [['place','places'],['partner','partners'],['service','services'],['campaign','campaigns']]) {
    rule('GET','admin/v3/(?:entities/'+kind+'|history/'+kind+'/'+item+')',feature,'view');
    rule('POST','admin/v3/entities/'+kind,feature,'create','edit');
}
rule('GET','admin/v3/providers(?:/overview)?','integrations','view');
rule('POST','admin/v3/providers','integrations','create','edit');
rule('POST','admin/v3/providers/mapping/(?:preview|apply)','integrations','edit');
rule('POST','admin/providers/probe-plan','integrations','edit');
rule('GET','admin/v3/place-proposals','approvals','view');
rule('POST','admin/v3/place-proposals','approvals','create');
rule('POST','admin/v3/place-proposals/'+item+'/(?:approve|reject|request-changes|apply)','approvals','approve');
rule('GET','admin/v3/settings/'+channel,'runtime-settings','view');
rule('POST','admin/v3/settings/'+channel,'runtime-settings','edit');
rule('POST','admin/v3/campaigns/'+item+'/suppression','campaigns','edit');
rule('GET','admin/v3/bookings/'+channel+'(?:/'+item+'/events)?','bookings','view');
rule('GET','admin/v3/service-templates(?:/'+item+')?','services','view');
rule('POST','admin/v3/service-templates','services','create');
rule('POST','admin/v3/service-templates/preview','services','create','edit');
rule('POST','admin/v3/service-templates/'+uuid,'services','edit');
rule('POST','admin/v3/service-templates/'+item+'/archive','services','delete');
rule('POST','admin/v3/service-templates/'+item+'/use','services','create');

export function canAccessPortal(method:string, path:string, permissions:string[]):boolean {
    try {validatePermissions(permissions);} catch {return false;}
    const route=path.split('?')[0].toLowerCase().replace(/\/+$/,'');
    const verb=method.toUpperCase()==='HEAD'?'GET':method.toUpperCase();
    if(verb==='GET'&&route==='/api/init-data') return true;
    const matching=rules.filter(([m,re])=>m===verb&&re.test(route));
    // More than one exact route pattern may match a static subroute and an ID.
    // Require every matching rule. Shared write routes admit either writer here
    // and authorize the validated operation in the handler or repository.
    return matching.length>0&&matching.every(([, ,feature,actions])=>
        permissions.includes(feature+':view')&&actions.some(action=>permissions.includes(feature+':'+action)));
}
export function scopedInitialData(data:Record<string,any>,permissions:string[]) {
    const view=(...features:string[])=>features.some(feature=>permissions.includes(feature+':view'));
    return {
        languages:data.languages??[],ui:data.ui??{},
        categories:view('categories','locations','places')?data.categories??[]:[],
        subcategories:view('categories','locations','places')?data.subcategories??[]:[],
        floors:view('floors')?data.floors??[]:[],
        locations:view('locations')?data.locations??{}:{},
        areaColors:[],areaVisualStyles:[],roofAppearances:[]
    };
}
