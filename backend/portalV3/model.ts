import {createHash} from 'node:crypto';

export const channels=['web','kiosk','mobile'] as const;
export type Channel=typeof channels[number];
export const locales=['vi','en','zh','ja','ko'];
export const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const keyPattern=/^[a-z][a-z0-9-]{0,47}$/;
export type Localized=Record<string,string|null>;
export type Revision<T>={id:string;revision:number;value:T};

export class PortalError extends Error {
    constructor(public status:number,public code:string,message:string){super(message);}
}
export function invalid(message:string):never {throw new PortalError(400,'INVALID_INPUT',message);}
export function missing(message='Không tìm thấy bản ghi.'):never {throw new PortalError(404,'NOT_FOUND',message);}
export function conflict(code:string,message:string):never {throw new PortalError(409,code,message);}
export function object(value:unknown,allowed?:readonly string[]):Record<string,any> {
    if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))
        invalid('Dữ liệu phải là một đối tượng.');
    const result=value as Record<string,any>;
    if(allowed&&Object.keys(result).some(key=>!allowed.includes(key))) invalid('Có trường dữ liệu không được hỗ trợ.');
    return result;
}
export function text(value:unknown,max=500):string {
    if(typeof value!=='string'||value.trim().length===0||value.length>max) invalid(`Văn bản phải có từ 1 đến ${max} ký tự.`);
    return value.trim();
}
export function integer(value:unknown,min:number,max:number):number {
    if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max) invalid(`Giá trị phải là số nguyên từ ${min} đến ${max}.`);
    return value;
}
export function id(value:unknown):string {
    if(typeof value!=='string'||!uuid.test(value)) invalid('Mã định danh không hợp lệ.');
    return value.toLowerCase();
}
export function channel(value:unknown):Channel {
    if(!channels.includes(value as Channel)) invalid('Kênh hiển thị không hợp lệ.');
    return value as Channel;
}
export function locale(value:unknown,defaultLocale='vi'):string {
    if(value===undefined) return defaultLocale;
    if(typeof value!=='string'||!/^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(value)) invalid('Mã ngôn ngữ không hợp lệ.');
    return value.toLowerCase()==='vn'?'vi':value.toLowerCase();
}
export function localized(value:unknown,max=500):Localized {
    const fields=object(value);
    if(Object.keys(fields).length>25) invalid('Có quá nhiều ngôn ngữ.');
    return Object.fromEntries(Object.entries(fields).map(([key,val])=>[locale(key),val===null?null:text(val,max)]));
}
export function url(value:unknown):string {
    try {
        const parsed=new URL(text(value,2048));
        if(['https:','http:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password) return parsed.href;
    } catch { /* report the same validation error */ }
    return invalid('Chỉ chấp nhận đường dẫn HTTP hoặc HTTPS hợp lệ.');
}
export function list<T>(value:unknown,max:number,parse:(item:unknown)=>T):T[] {
    if(!Array.isArray(value)||value.length>max) invalid(`Danh sách tối đa ${max} mục.`);
    return value.map(parse);
}
export function flag(value:unknown):boolean {
    if(typeof value!=='boolean') invalid('Trạng thái phải là đúng hoặc sai.');
    return value;
}
function slug(value:unknown):string {
    const key=text(value,48);
    if(!keyPattern.test(key)) invalid('Mã chỉ dùng chữ thường, số và dấu gạch ngang.');
    return key;
}
function canonical(value:any):any {
    if(Array.isArray(value)) return value.map(canonical);
    if(value&&typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
    return value;
}
export function snapshotDigest(value:unknown):string {
    return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

type FieldKind='text'|'number'|'boolean'|'link';
export type ExtraValue=string|number|boolean|null;
export type Field={key:string;label:string;kind:FieldKind;types:string[];required:boolean;public:boolean};
export type Settings={types:{key:string;label:string}[];fields:Field[];locales:string[];
    synonyms:{term:string;aliases:string[]}[];galleryIntervalSeconds:number;commercial:boolean};
export const defaultSettings:Settings={types:[{key:'poi',label:'Địa điểm'},{key:'shop',label:'Cửa hàng'},
    {key:'gate',label:'Cửa khởi hành'},{key:'service',label:'Dịch vụ'},{key:'hotel',label:'Khách sạn'},
    {key:'parking',label:'Nhà để xe'}],fields:[],locales,synonyms:[],galleryIntervalSeconds:10,commercial:true};
function uniqueKeys(values:{key:string}[]) {
    if(new Set(values.map(x=>x.key)).size!==values.length) invalid('Mã cấu hình bị trùng.');
}
export function validateSettings(input:unknown):Settings {
    const value=object(input,['types','fields','locales','synonyms','galleryIntervalSeconds','commercial']);
    const types=list(value.types,40,item=>{
        const row=object(item,['key','label']);return {key:slug(row.key),label:text(row.label,120)};
    });
    uniqueKeys(types);
    if(!types.some(type=>type.key==='poi')) invalid('Cần giữ loại địa điểm mặc định.');
    const fields=list(value.fields,50,item=>{
        const row=object(item,['key','label','kind','types','required','public']);
        if(!['text','number','boolean','link'].includes(row.kind)) invalid('Kiểu trường không hợp lệ.');
        const fieldTypes=list(row.types,40,slug);
        if(fieldTypes.some(type=>!types.some(candidate=>candidate.key===type))) invalid('Loại địa điểm của trường chưa tồn tại.');
        return {key:slug(row.key),label:text(row.label,120),kind:row.kind as FieldKind,types:fieldTypes,
            required:flag(row.required),public:flag(row.public)};
    });
    uniqueKeys(fields);
    const enabledLocales=[...new Set(list(value.locales,25,item=>locale(item)))];
    if(!enabledLocales.includes('vi')) invalid('Cần giữ tiếng Việt trong danh sách ngôn ngữ.');
    const synonyms=list(value.synonyms,100,item=>{
        const row=object(item,['term','aliases']);return {term:text(row.term,80),aliases:list(row.aliases,15,x=>text(x,80))};
    });
    return {types,fields,locales:enabledLocales,synonyms,galleryIntervalSeconds:integer(value.galleryIntervalSeconds,3,60),commercial:flag(value.commercial)};
}

export type Profile={names?:Localized;descriptions?:Localized;type?:string;phone?:string|null;website?:string|null;
    synonyms?:string[];codes?:string[];operational?:boolean;active?:boolean;extras?:Record<string,ExtraValue>;gallery?:unknown;
    schedule?:unknown};
export function validateProfile(input:unknown):Profile {
    const value=object(input,['names','descriptions','type','phone','website','synonyms','codes','operational','active','extras','gallery','schedule']);
    const profile:Profile={};
    if('names' in value) profile.names=localized(value.names);
    if('descriptions' in value) profile.descriptions=localized(value.descriptions,20000);
    if('type' in value) profile.type=slug(value.type);
    if('phone' in value) profile.phone=value.phone===null?null:text(value.phone,200);
    if('website' in value) profile.website=value.website===null?null:url(value.website);
    if('active' in value) profile.active=flag(value.active);
    if('operational' in value) profile.operational=flag(value.operational);
    if('synonyms' in value) profile.synonyms=list(value.synonyms,40,item=>text(item,120));
    if('codes' in value) profile.codes=list(value.codes,15,item=>text(item,40));
    if('gallery' in value) profile.gallery=value.gallery;
    if('schedule' in value) profile.schedule=value.schedule;
    if('extras' in value) {
        const entries=Object.entries(object(value.extras));
        if(entries.length>50) invalid('Quá nhiều trường tùy chỉnh.');
        profile.extras=Object.fromEntries(entries.map(([key,item])=>{
            if(item===null||typeof item==='boolean'||typeof item==='number'&&Number.isFinite(item)) return [slug(key),item];
            return [slug(key),text(item,2048)];
        }));
    }
    return profile;
}

export type LegacyPlace={id:string;name:string;mappedinId:string|null;floorId:string|null;legacyAreaId:number;
    names?:Localized;descriptions?:Localized;phone?:string|null;legacyHours?:string|null;legacyImage?:string|null;
    categoryId?:number|null;subCategoryId?:number|null;floorLabel?:string|null;mapFloorId?:string|null;codes?:string[];operational?:boolean;geometryAvailable?:boolean};
export type Place=Profile&{id:string;names:Localized;descriptions:Localized;type:string;revision:number;legacyAreaId:number|null;
    mappedinId:string|null;floorId:string|null;floorLabel:string|null;mapFloorId?:string|null;canNavigate:boolean;active:boolean;
    legacyHours:string|null;legacyImage:string|null;categoryId:number|null;subCategoryId:number|null};
export function buildPlaces(legacy:LegacyPlace[],profiles:Revision<Profile>[]):Place[] {
    const sources=new Map(legacy.map(row=>[row.id,row]));
    const drafts=new Map(profiles.map(row=>[row.id,row]));
    const counts=new Map<string,number>();
    for(const row of legacy) if(row.mappedinId) counts.set(row.mappedinId,(counts.get(row.mappedinId)??0)+1);
    return [...new Set([...sources.keys(),...drafts.keys()])].sort().map(key=>{
        const source=sources.get(key), draft=drafts.get(key), value=draft?.value??{}, mid=source?.mappedinId??null;
        return {...value,id:key,type:value.type??'poi',revision:draft?.revision??0,
            names:{vi:source?.name??null,...source?.names,...value.names},descriptions:{...source?.descriptions,...value.descriptions},
            phone:value.phone===undefined?source?.phone??null:value.phone,legacyHours:source?.legacyHours??null,
            legacyImage:source?.legacyImage??null,categoryId:source?.categoryId??null,subCategoryId:source?.subCategoryId??null,
            legacyAreaId:source?.legacyAreaId??null,floorId:source?.floorId??null,floorLabel:source?.floorLabel??null,
            mapFloorId:source?.mapFloorId??null,
            mappedinId:mid,canNavigate:mid!==null&&counts.get(mid)===1&&source?.geometryAvailable!==false,active:value.active!==false,
            operational:Boolean(source?.operational||value.operational||value.type==='gate'),codes:[...new Set([...(source?.codes??[]),...(value.codes??[])])]};
    });
}
export function resolvePlaceLink(places:readonly Place[],key:string) {
    const exact=places.find(place=>place.id===key.toLowerCase());
    if(exact) return exact.active?{state:'resolved',ids:[exact.id]}:{state:'retired',ids:[]};
    const ids=places.filter(place=>place.mappedinId===key&&place.active).map(place=>place.id);
    if(ids.length===1&&places.some(place=>place.id===ids[0]&&place.canNavigate)) return {state:'resolved',ids};
    return {state:ids.length?'ambiguous':'missing',ids};
}

export function pickText(fields:Localized,requested:string,preferences:string[]) {
    for(const key of new Set([requested,requested.split('-')[0],...preferences])) {
        if(fields[key]) return {text:fields[key],locale:key};
    }
    return {text:'',locale:null};
}
