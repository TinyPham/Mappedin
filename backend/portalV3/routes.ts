import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import type {Application,Request,RequestHandler,Response} from 'express';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {PlaceContentError} from '../places/placeContentModel';
import {PlaceReadError} from '../places/placeRepository';
import {ReleaseError} from '../releases/manifest';
import {getAdminAuthConfig} from '../auth';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {PortalWritePermissionError,portalWriteAuthorizer} from '../auth/portalPermissions';
import {validatePartner,validateCampaign} from './commerce';
import {evaluateOpeningSchedule,validateOpeningSchedule} from './openingHours';
import {validateGallery} from './gallery';
import {rankPlaces} from './search';
import {projectService,validateService} from './services';
import {projectParkingAvailability,projectAvailability,validateAvailabilityEvent,type ParkingAvailabilityEvent} from './availability';
import {GovernanceError} from './governance';
import {validateProviderProfile} from './providerRegistry';
import {BookingError,type BookingIntent,type BookingScope} from './booking';
import {PortalError,channel,channels,conflict,defaultSettings,flag,id,integer,invalid,locale,missing,object,pickText,resolvePlaceLink,
    snapshotDigest,text,validateProfile,validateSettings,type Channel,type Place,type Settings} from './model';
import {createPortalV3Repository,validateProfileExtensions,type EntityType,type Snapshot,type StoreActor} from './repository';

type Repository=ReturnType<typeof createPortalV3Repository>;
type RepositoryState=Awaited<ReturnType<Repository['published']>>;
const admin='/api/admin/v3';
const publicBase='/api/v1/sites/:siteId/channels/:channel';
const revision=(value:unknown)=>integer(value,0,2147483646);
function settingsTarget(req:Request) {
    const target=channel(req.params.channel);
    if(req.query.scope===undefined) return target;
    // Reuse the existing settings permission for the bulk operation.
    if(target!=='web'||req.query.scope!=='all') invalid('Phạm vi cấu hình không hợp lệ.');
    return 'all';
}
const maxCycle=60000;
const metricKinds=new Set(['search','place-open','campaign-impression','campaign-open','route-request','booking-referral']);
const entityFeatures = {place:'places',partner:'partners',campaign:'campaigns',service:'services'} as const;
const knownError=(error:unknown)=>error instanceof PortalError||error instanceof PlaceContentError||error instanceof PlaceReadError||
    error instanceof ReleaseError||error instanceof GovernanceError||error instanceof PortalWritePermissionError;
const one=(value:unknown)=>typeof value==='string'?value:invalid('Tham số không hợp lệ.');
const clean=(value:unknown,max:number)=>value===undefined||typeof value==='string'&&!value.trim()?'':text(value,max);
const validDate=(value:unknown)=>{
    const raw=text(value,45);
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(raw)) invalid('Thời gian phải kèm múi giờ.');
    const date=new Date(raw);
    if(!Number.isFinite(date.getTime())) invalid('Thời gian không hợp lệ.');
    return date;
};
const hash=(value:unknown)=>typeof value==='string'&&/^[a-f\d]{64}$/.test(value)?value:invalid('Mã kiểm tra nội dung không hợp lệ.');
const checkQuery=(req:Request,allowed:string[])=>{
    if(Object.keys(req.query).some(key=>!allowed.includes(key))) invalid('Tham số không được hỗ trợ.');
};
const publicUrl=(site:string,target:Channel)=>`/api/v1/sites/${encodeURIComponent(site)}/channels/${target}`;
const imagePath=(base:string,asset:{assetId:string;revision:number})=>`${base}/media/${asset.assetId}/${asset.revision}`;
const calendarDate=(value:unknown)=>{
    if(typeof value!=='string'||!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) invalid('Ngày phải theo dạng YYYY-MM-DD.');
    const date=new Date(`${value}T00:00:00Z`);
    if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value) invalid('Ngày không hợp lệ.');
    return value;
};

function visibleServices(content:Snapshot,target:Channel) {
    return (content.services??[]).filter(row=>row.value.active&&row.value.channels.includes(target));
}
function serviceView(row:NonNullable<Snapshot['services']>[number],language:string,content:Snapshot,now:number) {
    const value=projectService(row.value);
    const {settings}=content;
    const name=pickText(value.names,language,settings.locales),description=pickText(value.descriptions??{},language,settings.locales);
    const lobby=value.hotel?.lobbyPlaceId?content.places.find(place=>place.id===value.hotel.lobbyPlaceId&&place.active):null;
    const hotel=value.hotel?{amenities:value.hotel.amenities,lobby:lobby?{id:lobby.id,
        name:pickText(lobby.names,language,settings.locales).text,canNavigate:lobby.canNavigate}:null}:null;
    return {id:row.id,type:value.kind,name:name.text,nameLocale:name.locale,description:description.text,descriptionLocale:description.locale,
        placeIds:value.placeIds,resources:value.resources,actions:value.actions,
        offers:(value.offers??[]).filter(offer=>(!offer.startsAt||Date.parse(offer.startsAt)<=now)&&(!offer.endsAt||now<Date.parse(offer.endsAt))),
        ...(hotel?{hotel}:{}),availability:{status:'unknown',asOf:null}};
}

function effectiveCampaigns(snapshot:Snapshot,target:Channel,suppressions:Set<string>,now:number) {
    if(!snapshot.settings.commercial) return [];
    return snapshot.campaigns.filter(({id,value})=>value.enabled&&value.channels.includes(target)&&!suppressions.has(id)
        &&Date.parse(value.startsAt)<=now&&now<Date.parse(value.endsAt))
        .sort((a,b)=>b.value.priority-a.value.priority||a.id.localeCompare(b.id));
}

function isPublicMetricEntity(kind:string,key:string,content:Snapshot,target:Channel,suppressions:Set<string>,now:number) {
    if(kind==='booking-referral') return visibleServices(content,target).some(row=>row.id===key&&
        row.value.actions.some(action=>action.kind==='external-booking'));
    if(kind==='campaign-open'||kind==='campaign-impression') return effectiveCampaigns(content,target,suppressions,now).some(row=>row.id===key);
    return content.places.some(row=>row.id===key&&row.active&&(kind!=='route-request'||row.canNavigate));
}
function campaignView(campaign:Snapshot['campaigns'][number],base:string,language:string,settings:Settings) {
    const {id,value}=campaign;
    const {name,kind,sponsored,priority,ctaUrl,asset,minZoom,maxZoom,startsAt,endsAt}=value;
    return {id,name,kind,sponsored,priority,ctaUrl,minZoom,maxZoom,startsAt,endsAt,
        description:pickText(value.descriptions??{},language,settings.locales).text,imageUrl:asset?imagePath(base,asset):null};
}
function placeViews(content:Snapshot,target:Channel,suppressions:Set<string>,site:string,language:string,clock:Date) {
    const base=publicUrl(site,target);
    const badges=effectiveCampaigns(content,target,suppressions,clock.getTime());
    const byPlace=new Map<string,ReturnType<typeof campaignView>[]>();
    for(const entry of badges) for(const placeId of entry.value.placeIds) {
        const list=byPlace.get(placeId)??[];
        if(list.length<3) list.push(campaignView(entry,base,language,content.settings));
        byPlace.set(placeId,list);
    }
    const brands=new Map<string,string>();
    for(const partner of content.partners) if(partner.value.active)
        for(const placeId of partner.value.placeIds) if(!brands.has(placeId)) brands.set(placeId,partner.value.brand);
    const placeServices=new Map<string,{id:string;name:string;type:string}[]>();
    for(const row of visibleServices(content,target)) for(const placeId of row.value.placeIds) {
        const service={id:row.id,name:pickText(row.value.names,language,content.settings.locales).text,type:row.value.kind};
        placeServices.set(placeId,[...(placeServices.get(placeId)??[]),service]);
    }
    return content.places.filter(place=>place.active).map(place=>{
        const name=pickText(place.names,language,content.settings.locales), description=pickText(place.descriptions,language,content.settings.locales);
        const gallery=validateGallery(place.gallery??[])
            .map(photo=>({...photo,url:imagePath(base,photo)}));
        const openingStatus=evaluateOpeningSchedule(validateOpeningSchedule(place.schedule??null),clock);
        const extras=content.settings.fields.filter(field=>field.public&&(!field.types.length||field.types.includes(place.type))
            &&place.extras?.[field.key]!=null).map(field=>({key:field.key,label:field.label,kind:field.kind,value:place.extras[field.key]}));
        return {id:place.id,name:name.text,nameLocale:name.locale,type:place.type,description:description.text,
            descriptionLocale:description.locale,phone:place.phone,website:place.website??null,
            locationRef:place.canNavigate?{mappedinId:place.mappedinId,floorId:place.floorId,mappedinFloorId:place.mapFloorId??null}:null,
            floorId:place.floorId,mapFloorId:place.mapFloorId??null,floorLabel:place.floorLabel,canNavigate:place.canNavigate,categoryId:place.categoryId,
            subCategoryId:place.subCategoryId,gallery,legacyImage:place.legacyImage,legacyHours:place.legacyHours,
            openingStatus,brand:brands.get(place.id)??null,badges:place.operational?[]:byPlace.get(place.id)??[],extras,
            services:placeServices.get(place.id)??[],
            operational:place.operational,synonyms:[...new Set([...(place.synonyms??[]),...Object.values(place.names).filter(Boolean)])],codes:place.codes};
    });
}
type PlaceView=ReturnType<typeof placeViews>[number];
const omitRanking=({synonyms,codes,...place}:PlaceView)=>place;
const listView=(place:PlaceView)=>({id:place.id,name:place.name,nameLocale:place.nameLocale,type:place.type,brand:place.brand,
    floorId:place.floorId,mapFloorId:place.mapFloorId,floorLabel:place.floorLabel,categoryId:place.categoryId,subCategoryId:place.subCategoryId,
    canNavigate:place.canNavigate,locationRef:place.locationRef,operational:place.operational,openingStatus:place.openingStatus,
    badges:place.badges.map(({id,name,kind,sponsored})=>({id,name,kind,sponsored}))});
function searchQuery(query:string,settings:Settings) {
    const normalized=(value:string)=>value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/đ/g,'d').trim();
    const key=normalized(query);
    return settings.synonyms.find(row=>row.aliases.some(alias=>normalized(alias)===key))?.term??query;
}
function validUntil(content:Snapshot,views:PlaceView[],target:Channel,now:number) {
    let next=Math.floor(now/maxCycle+1)*maxCycle;
    for(const place of views) {
        const boundary=Date.parse(place.openingStatus.nextChangeAt??'');
        if(boundary>now&&boundary<next) next=boundary;
    }
    for(const {value} of content.campaigns) if(value.enabled&&value.channels.includes(target)) {
        for(const time of [value.startsAt,value.endsAt]) {
            const boundary=Date.parse(time);
            if(boundary>now&&boundary<next) next=boundary;
        }
    }
    return next;
}
function cursorCodec(secret:string) {
    const sign=(payload:string)=>createHmac('sha256',secret).update(`portal-v3:${payload}`).digest();
    return {
        encode(data:unknown) {
            const payload=Buffer.from(JSON.stringify(data)).toString('base64url');
            return `${payload}.${sign(payload).toString('base64url')}`;
        },
        read(raw:unknown) {
            const parts=text(raw,600).split('.');
            if(parts.length!==2||!parts.every(part=>/^[\w-]+$/.test(part))) return invalid('Phân trang không hợp lệ.');
            const supplied=Buffer.from(parts[1],'base64url'),expected=sign(parts[0]);
            if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected)) return invalid('Phân trang không hợp lệ.');
            return object(JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8')),['scope','until','offset']);
        }
    };
}

export function registerPortalV3Routes(app:Application,{repository,requireAdmin,site,now=()=>new Date(),storeWorkspace=false,publicReadOnly=false}:{
    repository:Repository;requireAdmin:RequestHandler;site:string;now?:()=>Date;storeWorkspace?:boolean;publicReadOnly?:boolean
}) {
    const cursors=cursorCodec(getAdminAuthConfig().jwtSecret);
    const handler=(work:(req:Request,res:Response)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
        if(publicReadOnly) res.set('Cache-Control','no-store');
        try {await work(req,res);}
        catch(error) {
            res.set('Cache-Control','no-store');
            if(error instanceof BookingError) return void res.status(error.code==='INVALID_BOOKING'?400:error.code==='BOOKING_SCOPE_MISMATCH'?404:409).json({code:error.code,error:error.message});
            if(knownError(error)) return void res.status((error as PortalError).status).json({code:(error as PortalError).code,error:(error as Error).message});
            console.error('Portal V3 request failed',req.method,req.route?.path,(error as any)?.code??'internal',(error as any)?.number??'');
            res.status(500).json({code:'V3_OPERATION_FAILED',error:'Không hoàn tất được thao tác. Vui lòng tải lại và thử lại.'});
        }
    };
    const edit=(req:Request)=>{
        const actor=verifiedPlaceContentActor(req);
        if((req as any).adminAuthMode!=='database') throw new PortalError(403,'DATABASE_ACCOUNT_REQUIRED','Cần dùng tài khoản quản trị trong staging.');
        if((req as any).adminAccount?.mustChangePassword) throw new PortalError(403,'PASSWORD_CHANGE_REQUIRED','Cần đổi mật khẩu trước khi chỉnh sửa.');
        requirePlaceContentSameOrigin(req);
        return actor;
    };
    const contentKind=(value:unknown):Exclude<EntityType,'settings'>=>typeof value==='string'&&Object.prototype.hasOwnProperty.call(entityFeatures,value)
        ?value as Exclude<EntityType,'settings'>:invalid('Loại hồ sơ không hợp lệ.');
    const validated=<T>(fn:()=>T):T=>{
        try {return fn();}catch(error) {if(knownError(error)) throw error;return invalid((error as Error)?.message??'Dữ liệu không hợp lệ.');}
    };
    if(!publicReadOnly) {
    if(storeWorkspace) {
        const base=admin+'/store-workspace';
        const storeActor=(req:Request):StoreActor=>{
            const auth=req as Request & {adminAccount?:AdminUserRecord;adminAuthMode?:string};
            const account=auth.adminAccount;
            if(auth.adminAuthMode!=='database'||!account)
                throw new PortalError(403,'DATABASE_ACCOUNT_REQUIRED','Cần tài khoản cơ sở dữ liệu.');
            if(req.method==='POST') requirePlaceContentSameOrigin(req);
            return {id:account.id,username:account.username,tokenVersion:account.tokenVersion};
        };
        app.get(base,requireAdmin,handler(async(req,res)=>res.json(await repository.storeWorkspace(storeActor(req)))));
        app.get(base+'/places/:id',requireAdmin,handler(async(req,res)=>res.json(await repository.storePlace(storeActor(req),id(req.params.id)))));
        app.post(base+'/places/:id',requireAdmin,handler(async(req,res)=>{
            const actor=storeActor(req),body=object(req.body,['expectedRevision','sourceHash','value']);
            const fields=object(body.value,['names','descriptions','phone','website','schedule']);
            if(!Object.keys(fields).length) return invalid('Chọn ít nhất một trường thông tin để cập nhật.');
            const value=validated(()=>validateProfileExtensions(validateProfile(fields)));
            return res.json(await repository.storePlaceDraft(actor,id(req.params.id),revision(body.expectedRevision),value,
                body.sourceHash===undefined?undefined:hash(body.sourceHash)));
        }));
        app.post(base+'/campaigns',requireAdmin,handler(async(req,res)=>{
            const actor=storeActor(req),body=object(req.body,['id','expectedRevision','value','action']);
            if(body.action!=='submit'&&body.action!=='publish') return invalid('Chọn gửi duyệt hoặc tự đăng.');
            const key=body.id==null?null:id(body.id),expected=revision(body.expectedRevision);
            if(!key&&expected!==0) return invalid('Ưu đãi mới phải có phiên bản 0.');
            const value=validated(()=>validateCampaign(body.value));
            if(value.asset||value.sponsored) return invalid('Ưu đãi cửa hàng dùng thông tin ưu đãi trực tiếp.');
            return res.json(await repository.saveStoreCampaign(actor,key,expected,value,body.action));
        }));
        app.post(base+'/campaigns/:id/review',requireAdmin,handler(async(req,res)=>{
            const actor=storeActor(req),body=object(req.body,['expectedRevision','action']);
            if(body.action!=='approve'&&body.action!=='reject') return invalid('Chọn duyệt hoặc từ chối.');
            return res.json(await repository.reviewStoreCampaign(actor,id(req.params.id),revision(body.expectedRevision),body.action));
        }));
    }
    app.get(admin+'/places',requireAdmin,handler(async(req,res)=>{
        checkQuery(req,['q','offset','limit','picker','summary']);
        if(req.query.summary!==undefined) {
            checkQuery(req,['summary']);
            if(req.query.summary!=='true') return invalid('Tham số tổng hợp không hợp lệ.');
            const places=await repository.getPlaces();
            const active=places.filter(place=>place.active);
            const floors=new Map<string,{id:string|null;label:string;value:number}>();
            for(const place of active) {
                const floorId=place.floorId||place.mapFloorId||null;
                const label=place.floorLabel||floorId||'Chưa xác định tầng';
                const key=floorId?`id:${floorId}`:`label:${label}`;
                const current=floors.get(key);
                if(current) {
                    current.value++;
                    if(place.floorLabel) current.label=place.floorLabel;
                } else floors.set(key,{id:floorId,label,value:1});
            }
            const labelCounts=new Map<string,number>();
            for(const {label} of floors.values()) labelCounts.set(label,(labelCounts.get(label)??0)+1);
            const ranked=[...floors.values()].map(({id,label,value})=>({
                label:id&&(labelCounts.get(label)??0)>1?`${label} · ${id}`:label,value
            }))
                .sort((a,b)=>b.value-a.value||a.label.localeCompare(b.label,'vi'));
            const breakdown=ranked.slice(0,8);
            if(ranked.length>8) breakdown.push({label:'Các tầng còn lại',value:ranked.slice(8).reduce((sum,row)=>sum+row.value,0)});
            res.set('Cache-Control','no-store').json({total:places.length,active:active.length,
                navigable:active.filter(place=>place.canNavigate).length,floors:breakdown});
            return;
        }
        const q=clean(req.query.q,160);
        const offset=req.query.offset===undefined?0:integer(Number(one(req.query.offset)),0,20000);
        const limit=req.query.limit===undefined?60:integer(Number(one(req.query.limit)),1,100);
        const all=(await repository.getPlaces()).map(place=>({id:place.id,revision:place.revision,active:place.active,
            legacyAreaId:place.legacyAreaId,mappedinId:place.mappedinId,canNavigate:place.canNavigate,type:place.type,
            name:pickText(place.names,'vi',defaultSettings.locales).text,floorLabel:place.floorLabel,
            synonyms:[...Object.values(place.names).filter(Boolean),...(place.synonyms??[]),place.id,place.mappedinId??'',
                String(place.legacyAreaId??'')],codes:place.codes}));
        const rows=rankPlaces(all,q);
        if(req.query.picker==='true') return res.json({items:rows.filter(row=>row.active).slice(0,5000)
            .map(row=>({id:row.id,name:row.name,floorLabel:row.floorLabel})),total:rows.length});
        res.json({items:rows.slice(offset,offset+limit).map(({synonyms,codes,...row})=>row),total:rows.length});
    }));
    app.get(admin+'/places/:id',requireAdmin,handler(async(req,res)=>res.json(await repository.getPlace(id(req.params.id)))));
    app.get(admin+'/metrics',requireAdmin,handler(async(req,res)=>{
        checkQuery(req,['format','days','channel','dimension']);
        if(req.query.format!==undefined&&req.query.format!=='csv') invalid('Định dạng báo cáo không hợp lệ.');
        if(req.query.dimension!==undefined&&req.query.dimension!=='entity') invalid('Chiều báo cáo không hợp lệ.');
        const detail=req.query.dimension==='entity';
        const days=req.query.days===undefined?30:integer(Number(one(req.query.days)),1,30);
        const target=req.query.channel===undefined?null:channel(req.query.channel);
        const asOfDay=new Date(now().getTime()+7*3_600_000).toISOString().slice(0,10);
        const items=await repository.metrics({days,target,detail,asOfDay});
        res.set('Cache-Control','no-store');
        if(req.query.format==='csv') {
            const keys=['day','channel','kind','total',...(detail?['releaseId','entityId']:[])];
            return res.type('text/csv').attachment('bao-cao-tuong-tac.csv')
                .send([keys.join(','),...items.map(row=>keys.map(key=>row[key]).join(','))].join('\r\n'));
        }
        return res.json({days,asOfDay,items});
    }));
    app.post(admin+'/place-import/:action',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),action=req.params.action;
        if(action!=='preview'&&action!=='apply') return missing();
        const body=object(req.body,action==='apply'?['csv','digest']:['csv']);
        res.json(await repository.importPlaces(body.csv,actor,action==='apply'?hash(body.digest):undefined,
            portalWriteAuthorizer(req,'places')));
    }));
    app.get(admin+'/providers',requireAdmin,handler(async(req,res)=>{
        checkQuery(req,[]);
        res.json(await repository.providerOverview(now()));
    }));
    app.post(admin+'/providers',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),body=object(req.body,['expectedRevision','value']);
        const value=validateProviderProfile(body.value),expected=revision(body.expectedRevision);
        portalWriteAuthorizer(req,'integrations')?.(expected===0?'create':'edit');
        res.json(await repository.writeProvider(value,expected,actor));
    }));
    app.post(admin+'/availability/events',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),event=validated(()=>validateAvailabilityEvent(req.body));
        event.serviceId=id(event.serviceId);
        res.status(202).json(await repository.acceptAvailability(event,actor,now()));
    }));
    app.get(admin+'/place-proposals',requireAdmin,handler(async(req,res)=>{
        checkQuery(req,['partnerId']);
        res.json({items:await repository.listPlaceProposals(id(req.query.partnerId))});
    }));
    app.post(admin+'/place-proposals',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),body=object(req.body,['partnerId','placeId','schedule']);
        const schedule=validated(()=>validateOpeningSchedule(body.schedule));
        res.status(201).json(await repository.submitHoursProposal(id(body.partnerId),id(body.placeId),schedule,actor,now()));
    }));
    app.post(admin+'/place-proposals/:id/:action',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),body=object(req.body,['expectedRevision']),action=req.params.action;
        if(action!=='approve'&&action!=='reject'&&action!=='request-changes'&&action!=='apply') return missing();
        res.json(await repository.reviewHoursProposal(id(req.params.id),action,revision(body.expectedRevision),actor,now()));
    }));
    app.get(admin+'/entities/:kind',requireAdmin,handler(async(req,res)=>{
        const kind=contentKind(req.params.kind);
        if(kind==='place') return missing();
        res.json({items:await repository.getDrafts(kind)});
    }));
    app.post(admin+'/entities/:kind',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),kind=contentKind(req.params.kind),body=object(req.body,['id','expectedRevision','sourceHash','value']);
        const key=body.id==null?null:id(body.id),expected=revision(body.expectedRevision);
        const value=validated(()=>kind==='place'?validateProfileExtensions(validateProfile(body.value)):
            kind==='partner'?validatePartner(body.value):kind==='campaign'?validateCampaign(body.value):validateService(body.value));
        if(!key&&expected!==0) invalid('Hồ sơ mới phải có phiên bản 0.');
        if(key&&kind!=='place'&&expected===0) invalid('Hồ sơ mới nhận mã từ máy chủ.');
        const sourceHash=body.sourceHash===undefined?undefined:hash(body.sourceHash);
        portalWriteAuthorizer(req,entityFeatures[kind])?.(key===null?'create':'edit');
        res.json(await repository.write(kind,key,expected,value,actor,sourceHash));
    }));
    app.get(admin+'/history/:kind/:id',requireAdmin,handler(async(req,res)=>{
        res.json({items:await repository.history(contentKind(req.params.kind),id(req.params.id))});
    }));
    app.get(admin+'/settings/:channel',requireAdmin,handler(async(req,res)=>{
        res.json(await repository.getSettings(settingsTarget(req)));
    }));
    app.post(admin+'/settings/:channel',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),target=settingsTarget(req);
        const body=object(req.body,target==='all'?['expectedRevision','value','overwriteMixed']:['expectedRevision','value']);
        const overwriteMixed=body.overwriteMixed===undefined?false:flag(body.overwriteMixed);
        res.json(await repository.writeSettings(target,revision(body.expectedRevision),validateSettings(body.value),actor,overwriteMixed));
    }));
    app.get(admin+'/releases',requireAdmin,handler(async(req,res)=>res.json(await repository.releases(channel(req.query.channel)))));
    app.get(admin+'/releases/:id',requireAdmin,handler(async(req,res)=>res.json(await repository.candidate(id(req.params.id)))));
    app.post(admin+'/releases',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),scope=object(req.body).channel;
        if(scope==='all') {
            const body=object(req.body,['channel','label','expectedRevisions']);
            const expected=object(body.expectedRevisions,channels);
            return res.json(await repository.prepareAll(text(body.label,200),{
                web:revision(expected.web),kiosk:revision(expected.kiosk),mobile:revision(expected.mobile)
            },actor));
        }
        const body=object(req.body,['channel','label','expectedRevision','restoreId']);
        res.json(await repository.prepare(channel(body.channel),text(body.label,200),revision(body.expectedRevision),actor,body.restoreId==null?null:id(body.restoreId)));
    }));
    app.post(admin+'/releases/:id/:action',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),action=req.params.action;
        if(action!=='approve'&&action!=='publish'&&action!=='schedule') return missing();
        const body=object(req.body,action==='schedule'?['digest','runAt']:['digest','targets']);
        const anchor={id:id(req.params.id),digest:hash(body.digest)};
        if(action!=='schedule'&&body.targets!==undefined) {
            if(!Array.isArray(body.targets)||body.targets.length!==channels.length) invalid('Cần chỉ định đủ ba bản phát hành.');
            const targets=body.targets.map(value=>{
                const target=object(value,['id','digest']);
                return {id:id(target.id),digest:hash(target.digest)};
            });
            return res.json(await repository.releaseActionAll(anchor,action,targets,actor));
        }
        res.json(await repository.releaseAction(anchor.id,action,anchor.digest,actor,action==='schedule'?validDate(body.runAt):undefined));
    }));
    app.post(admin+'/campaigns/:id/suppression',requireAdmin,handler(async(req,res)=>{
        const actor=edit(req),body=object(req.body,['suppressed']);
        res.json(await repository.suppressCampaign(id(req.params.id),flag(body.suppressed),actor));
    }));

    }

    const targetFor=(req:Request)=>{
        if(req.params.siteId!==site) return missing();
        return channel(req.params.channel);
    };
    const published=async(req:Request,target:Channel)=>{
        const state=await repository.published(target);
        const expected=req.get('X-Portal-Release');
        if(expected!==undefined&&id(expected)!==state.releaseId) conflict('RELEASE_CHANGED','Bản phát hành đã đổi. Tải lại dữ liệu.');
        return state;
    };
    const requireContent=(state:RepositoryState)=>{
        if(!state.content) return missing('Kênh này chưa có bản phát hành.');
        return state.content;
    };
    const bookingScope=(req:Request):BookingScope=>{
        const target=targetFor(req),token=req.get('X-Booking-Session');
        if(!token||!(/^[a-f0-9]{64}$/.test(token))) throw new PortalError(401,'BOOKING_SESSION_REQUIRED','Cần phiên đặt chỗ hợp lệ.');
        return {siteId:site,channel:target,subjectId:createHash('sha256').update(token).digest('hex')};
    };
    const bookingView=(intent:BookingIntent)=>({id:intent.id,serviceId:intent.serviceId,actionKey:intent.actionKey,status:intent.status,
        expiresAt:new Date(intent.expiresAt).toISOString(),handoffAt:intent.handoffAt===undefined?null:new Date(intent.handoffAt).toISOString()});
    if(!publicReadOnly) {
    app.post(publicBase+'/bookings',handler(async(req,res)=>{
        requirePlaceContentSameOrigin(req);
        const scope=bookingScope(req),body=object(req.body,['serviceId','actionKey','idempotencyKey','releaseId']);
        const result=await repository.startBooking(scope,id(body.serviceId),text(body.actionKey,160),id(body.idempotencyKey),id(body.releaseId),now());
        res.set('Cache-Control','no-store').json({intent:bookingView(result.intent),url:result.url});
    }));
    app.get(publicBase+'/bookings/:id',handler(async(req,res)=>{
        checkQuery(req,[]);
        res.set('Cache-Control','no-store').json({intent:bookingView(await repository.bookingStatus(bookingScope(req),id(req.params.id),false,now()))});
    }));
    app.post(publicBase+'/bookings/:id/cancel',handler(async(req,res)=>{
        requirePlaceContentSameOrigin(req);
        object(req.body,[]);
        res.set('Cache-Control','no-store').json({intent:bookingView(await repository.bookingStatus(bookingScope(req),id(req.params.id),true,now()))});
    }));
    }
    app.get('/api/v1/sites',handler(async(_req,res)=>res.json({items:[{id:site,channels:['web','kiosk','mobile']}]})));
    app.get(publicBase+'/bootstrap',handler(async(req,res)=>{
        checkQuery(req,[]);
        const target=targetFor(req),state=await published(req,target);
        const settings=state.content?.settings??defaultSettings;
        const body={apiVersion:1,siteId:site,channel:target,releaseId:state.releaseId,revision:state.revision,
            languages:settings.locales,placeTypes:settings.types,galleryIntervalMs:settings.galleryIntervalSeconds*1000,
            capabilities:{places:Boolean(state.content),search:Boolean(state.content),campaigns:Boolean(state.content&&settings.commercial),
                services:Boolean(state.content&&visibleServices(state.content,target).length)}};
        const etag=`"${snapshotDigest(body)}"`;
        res.set('ETag',etag);
        if(req.get('If-None-Match')===etag) return res.status(304).end();
        return res.json(body);
    }));
    if(!publicReadOnly) app.post(publicBase+'/metrics',handler(async(req,res)=>{
        requirePlaceContentSameOrigin(req);
        const target=targetFor(req),body=object(req.body,['id','releaseId','kind','consent','entityId']);
        if(body.consent!==true||typeof body.kind!=='string'||!metricKinds.has(body.kind)) invalid('Sự kiện tương tác không hợp lệ.');
        const eventId=id(body.id),releaseId=id(body.releaseId),entityId=body.entityId===undefined?null:id(body.entityId);
        if(body.kind==='search'&&entityId) invalid('Sự kiện tìm kiếm không nhận mã đối tượng.');
        if(body.kind==='campaign-impression'&&!entityId) invalid('Cần mã chương trình ưu đãi.');
        res.set('Cache-Control','no-store');
        if(/bot|crawler|spider|slurp/i.test(req.get('User-Agent')??'')) return res.status(202).json({accepted:false});
        if(entityId) {
            const state=await published(req,target);
            if(state.releaseId!==releaseId) conflict('RELEASE_CHANGED','Bản phát hành đã đổi.');
            if(!isPublicMetricEntity(body.kind,entityId,requireContent(state),target,state.suppressions,now().getTime()))
                return missing('Không tìm thấy đối tượng trên kênh này.');
        }
        res.status(202).json(await repository.recordMetric(target,releaseId,eventId,body.kind,entityId));
    }));
    const lookup:RequestHandler=handler(async(req,res)=>{
        checkQuery(req,['q','locale','floorId','type','brand','openNow','offer','limit','cursor']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state),clock=now();
        const query=clean(req.query.q,160),language=locale(req.query.locale),floorId=clean(req.query.floorId,80),
            type=clean(req.query.type,48),brand=clean(req.query.brand,100),openNow=req.query.openNow==='true',offer=req.query.offer==='true';
        for(const key of ['openNow','offer']) if(req.query[key]!==undefined&&!['true','false'].includes(req.query[key] as string)) invalid('Bộ lọc trạng thái không hợp lệ.');
        const limit=req.query.limit===undefined?30:integer(Number(one(req.query.limit)),1,100);
        const views=placeViews(content,target,state.suppressions,site,language,clock);
        const matches=rankPlaces(views.filter(place=>(!type||type===place.type)&&(!brand||brand===place.brand)&&(!offer||place.badges.length>0)),
            searchQuery(query,content.settings),{floorId,openNow});
        const until=validUntil(content,views,target,clock.getTime());
        const scope=snapshotDigest([site,target,state.releaseId,language,query,floorId,type,brand,openNow,offer,limit,[...state.suppressions].sort()]);
        let offset=0;
        if(req.query.cursor!==undefined) {
            const cursor=cursors.read(req.query.cursor);
            if(cursor.scope!==scope||cursor.until<=clock.getTime()) conflict('CURSOR_EXPIRED','Kết quả đã thay đổi. Tìm lại từ trang đầu.');
            offset=integer(cursor.offset,0,20000);
        }
        res.json({releaseId:state.releaseId,asOf:clock.toISOString(),expiresAt:new Date(until).toISOString(),total:matches.length,
            items:matches.slice(offset,offset+limit).map(listView),nextCursor:offset+limit<matches.length?cursors.encode({scope,until,offset:offset+limit}):null});
    });
    app.get(publicBase+'/places',lookup);
    app.get(publicBase+'/search',lookup);
    app.get(publicBase+'/places/:id',handler(async(req,res)=>{
        checkQuery(req,['locale']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state),clock=now(),key=id(req.params.id);
        const place=placeViews({...content,places:content.places.filter(place=>place.id===key)},target,state.suppressions,site,locale(req.query.locale),clock)[0];
        if(!place) return missing('Không tìm thấy địa điểm.');
        res.json({releaseId:state.releaseId,place:omitRanking(place)});
    }));
    app.get(publicBase+'/place-links/resolve',handler(async(req,res)=>{
        checkQuery(req,['place','legacy','locale']);
        if((req.query.place!==undefined)===(req.query.legacy!==undefined)) invalid('Chọn một loại liên kết địa điểm.');
        const target=targetFor(req),state=await published(req,target),content=requireContent(state);
        let key=req.query.place!==undefined?id(req.query.place):text(req.query.legacy,180);
        const visited=new Set<string>();
        while(Object.prototype.hasOwnProperty.call(content.aliases,key)) {
            if(visited.has(key)||visited.size>=20) return missing();
            visited.add(key);key=content.aliases[key];
        }
        const resolved=resolvePlaceLink(content.places,key);
        const candidates=content.places.filter(place=>resolved.ids.includes(place.id)).map(place=>({id:place.id,
            name:pickText(place.names,locale(req.query.locale),content.settings.locales).text,floorLabel:place.floorLabel,canNavigate:place.canNavigate}));
        res.json({releaseId:state.releaseId,state:resolved.state,candidates});
    }));
    app.get(publicBase+'/campaigns',handler(async(req,res)=>{
        checkQuery(req,['locale']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state),language=locale(req.query.locale);
        const clock=now(),base=publicUrl(site,target);
        res.json({releaseId:state.releaseId,asOf:clock.toISOString(),items:effectiveCampaigns(content,target,state.suppressions,clock.getTime())
            .map(entry=>({...campaignView(entry,base,language,content.settings),placeIds:entry.value.placeIds}))});
    }));
    app.get(publicBase+'/services',handler(async(req,res)=>{
        checkQuery(req,['locale','type','placeId']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state);
        const language=locale(req.query.locale),kind=clean(req.query.type,48),placeId=req.query.placeId===undefined?null:id(req.query.placeId);
        const asOf=now().getTime();
        const entries=visibleServices(content,target).filter(row=>(!kind||row.value.kind===kind)&&(!placeId||row.value.placeIds.includes(placeId)));
        res.json({releaseId:state.releaseId,items:entries.map(row=>serviceView(row,language,content,asOf))});
    }));
    app.get(publicBase+'/services/:id',handler(async(req,res)=>{
        checkQuery(req,['locale']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state),key=id(req.params.id);
        const entry=visibleServices(content,target).find(row=>row.id===key);
        if(!entry) return missing('Không tìm thấy dịch vụ.');
        res.json({releaseId:state.releaseId,service:serviceView(entry,locale(req.query.locale),content,now().getTime())});
    }));
    app.get(publicBase+'/services/:id/availability',handler(async(req,res)=>{
        checkQuery(req,['checkIn','checkOut']);
        const target=targetFor(req),state=await published(req,target),content=requireContent(state),key=id(req.params.id);
        const service=visibleServices(content,target).find(row=>row.id===key)?.value;
        if(!service||!['parking','hotel'].includes(service.kind)) return missing('Dịch vụ chưa hỗ trợ tra cứu khả dụng.');
        let period='';
        if(service.kind==='hotel') {
            const checkIn=calendarDate(req.query.checkIn),checkOut=calendarDate(req.query.checkOut);
            const nights=(Date.parse(checkOut)-Date.parse(checkIn))/86400000;
            if(nights<1||nights>90) invalid('Khoảng ngày đặt phòng phải từ 1 đến 90 đêm.');
            period=`${checkIn}/${checkOut}`;
        } else if(req.query.checkIn!==undefined||req.query.checkOut!==undefined) invalid('Tình trạng bãi xe xem theo thời điểm hiện tại.');
        const clock=now(),ttl=service.kind==='parking'?120000:900000;
        const events=await repository.serviceEvents(state.releaseId,target,key,service.resources,period);
        const readings=events.map(event=>projectAvailability(event,clock,ttl));
        const parking=service.kind==='parking'?projectParkingAvailability(events.filter((event):event is ParkingAvailabilityEvent=>event.kind==='parking'),
            service.resources,clock,ttl):null;
        res.json({releaseId:state.releaseId,serviceId:key,asOf:clock.toISOString(),readings,total:parking?.total??null,groups:parking?.groups??[]});
    }));
    app.get(publicBase+'/media/:assetId/:revision',handler(async(req,res)=>{
        checkQuery(req,[]);
        const target=targetFor(req),ref={assetId:id(req.params.assetId),revision:integer(Number(req.params.revision),1,2147483646)};
        const matches=(asset:{assetId:string;revision:number})=>asset.assetId===ref.assetId&&asset.revision===ref.revision;
        const clock=now().getTime();
        const file=await repository.readMedia(target,ref,(content,suppressed)=>(content.places.some(place=>place.active&&validateGallery(place.gallery??[]).some(matches))
            ||effectiveCampaigns(content,target,suppressed,clock).some(({value})=>value.asset&&matches(value.asset))));
        res.set({'Content-Type':file.mimeType,'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
            'Content-Security-Policy':"sandbox; default-src 'none'",'Cache-Control':'no-store'}).send(file.bytes);
    }));
}
