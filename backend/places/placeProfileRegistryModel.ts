import {PlaceContentError,validateContentChanges,type PlaceContent} from './placeContentModel';

export type ProfileLocale={code:string;label:string;aliases:string[];fallback:string|null;font:'system';direction:'ltr';sdkLocale:null};
export type ProfileField={id:string;label:string;type:'text'|'number'|'date'|'enum'|'link'|'media'|'localizedText';required:boolean;
    maxLength?:number;min?:number;max?:number;options?:{value:string;label:string}[]};
export type PlaceProfileRegistry={schemaVersion:1;defaultLocale:string;locales:ProfileLocale[];fields:ProfileField[]};
export type ExtendedContent={locales:Record<string,Partial<Record<'name'|'description'|'locationDetail',string|null>>>;custom:Record<string,any>};
export const PLACE_PROFILE_CAPABILITIES=Object.freeze({fonts:['system'],directions:['ltr'],sdkLocales:[],
    fieldTypes:['text','number','date','enum','link','media','localizedText'],
    limits:{maxRegistryBytes:262144,maxExtendedBytes:1048576,maxLocales:64,maxFields:128}});
export const LEGACY_LOCALE_FIELDS:Readonly<Record<string,Record<string,string>>>=Object.freeze({
    vi:{name:'VN',description:'InformationVI',locationDetail:'LocationDetail_VN'},
    en:{name:'EN',description:'InformationEN',locationDetail:'LocationDetail_EN'},
    zh:{name:'ZH',description:'InformationZH',locationDetail:'LocationDetail_ZH'},
    ja:{name:'JA',description:'InformationJA',locationDetail:'LocationDetail_JA'},
    ko:{name:'KO',description:'InformationKO',locationDetail:'LocationDetail_KO'}
});
export const DEFAULT_PLACE_PROFILE_REGISTRY:PlaceProfileRegistry={schemaVersion:1,defaultLocale:'vi',
    locales:[['vi','Tiếng Việt'],['en','English'],['zh','中文'],['ja','日本語'],['ko','한국어']].map(([code,label])=>
        ({code,label,aliases:code==='vi'?['vn']:[],fallback:code==='en'?null:'en',font:'system',direction:'ltr',sdkLocale:null})),fields:[]};
const own=(o:object,k:string)=>Object.prototype.hasOwnProperty.call(o,k);
export const isProfileObject=(v:unknown):v is Record<string,any>=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&
    [Object.prototype,null].includes(Object.getPrototypeOf(v));
const bad=(message:string):never=>{throw new PlaceContentError(400,'INVALID_PROFILE_REGISTRY',message);};
function keys(v:unknown,allowed:string[],message:string):asserts v is Record<string,any> {
    if(!isProfileObject(v)||Object.keys(v).some(k=>!allowed.includes(k))) bad(message);
}
function text(v:unknown,max:number):v is string{return typeof v==='string'&&v.trim().length>0&&v.length<=max;}
function code(v:unknown):v is string{return typeof v==='string'&&v.length<=35&&/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(v);}
export function validateProfileRegistry(value:unknown):PlaceProfileRegistry {
    keys(value,['schemaVersion','defaultLocale','locales','fields'],'Unknown registry configuration.');
    if(value.schemaVersion!==1||!Array.isArray(value.locales)||value.locales.length<5||value.locales.length>64||
        !Array.isArray(value.fields)||value.fields.length>128) bad('Registry schema/collection bounds are invalid.');
    const codes=new Set<string>(),aliases=new Set<string>();
    for(const locale of value.locales) {
        keys(locale,['code','label','aliases','fallback','font','direction','sdkLocale'],'Unknown locale capability.');
        if(!code(locale.code)||!text(locale.label,200)||!Array.isArray(locale.aliases)||locale.aliases.length>16||
            locale.font!=='system'||locale.direction!=='ltr'||locale.sdkLocale!==null||
            !(locale.fallback===null||code(locale.fallback))||codes.has(locale.code)) bad('Invalid or duplicate locale.');
        codes.add(locale.code);
        for(const alias of locale.aliases) {
            if(!code(alias)||aliases.has(alias)) bad('Invalid or duplicate locale alias.');aliases.add(alias);
        }
    }
    if([...aliases].some(a=>codes.has(a))) bad('Locale aliases conflict with canonical codes.');
    for(const required of Object.keys(LEGACY_LOCALE_FIELDS)) if(!codes.has(required)) bad('Existing source locales cannot be removed.');
    if(!value.locales.find((l:ProfileLocale)=>l.code==='vi').aliases.includes('vn')) bad('The vn alias for vi is required.');
    if(!codes.has(value.defaultLocale)) bad('Default locale must exist.');
    const locales=new Map<string,ProfileLocale>(value.locales.map((l:ProfileLocale)=>[l.code,l]));
    for(const locale of value.locales as ProfileLocale[]) {
        const seen=new Set<string>();let next:ProfileLocale|undefined=locale;
        while(next) {
            if(seen.has(next.code)) bad('Locale fallback cycle.');seen.add(next.code);
            if(next.fallback!==null&&!locales.has(next.fallback)) bad('Unknown locale fallback.');
            next=next.fallback===null?undefined:locales.get(next.fallback);
        }
    }
    const ids=new Set<string>();
    for(const field of value.fields) {
        keys(field,['id','label','type','required','maxLength','min','max','options'],'Unknown custom-field configuration.');
        if(typeof field.id!=='string'||!/^[a-z][a-z0-9_]{0,63}$/.test(field.id)||['constructor','prototype'].includes(field.id)||
            ids.has(field.id)||!text(field.label,200)||!PLACE_PROFILE_CAPABILITIES.fieldTypes.includes(field.type)||typeof field.required!=='boolean')
            bad('Invalid or duplicate custom field.');
        ids.add(field.id);
        if(own(field,'maxLength')&&(!['text','localizedText'].includes(field.type)||!Number.isInteger(field.maxLength)||field.maxLength<1||field.maxLength>20000))
            bad('Invalid text bound.');
        for(const bound of ['min','max']) if(own(field,bound)&&(field.type!=='number'||typeof field[bound]!=='number'||!Number.isFinite(field[bound]))) bad('Invalid numeric bound.');
        if(field.min!==undefined&&field.max!==undefined&&field.min>field.max) bad('Numeric bounds are reversed.');
        if(field.type==='enum') {
            if(!Array.isArray(field.options)||!field.options.length||field.options.length>100) bad('Enum options required.');
            const options=new Set<string>();
            for(const option of field.options){keys(option,['value','label'],'Unknown enum option configuration.');
                if(!text(option.value,100)||!text(option.label,200)||options.has(option.value))bad('Invalid/duplicate enum option.');options.add(option.value);}
        } else if(own(field,'options')) bad('Only enum fields support options.');
    }
    const serialized=JSON.stringify(value);
    if(Buffer.byteLength(serialized,'utf8')>PLACE_PROFILE_CAPABILITIES.limits.maxRegistryBytes)bad('Registry document exceeds its aggregate byte limit.');
    return JSON.parse(serialized);
}
export function resolveProfileLocale(input:string,registry:PlaceProfileRegistry):string {
    const locale=registry.locales.find(l=>l.code===input||l.aliases.includes(input));
    if(!locale) throw new PlaceContentError(400,'UNKNOWN_PROFILE_LOCALE','Locale is not declared in the registry.');
    return locale.code;
}
function localized(value:unknown,field:ProfileField,registry:PlaceProfileRegistry):Record<string,string|null> {
    if(!isProfileObject(value)) bad('Localized text must be a locale dictionary.');
    const output:Record<string,string|null>={};
    for(const [alias,v] of Object.entries(value)) {
        const locale=resolveProfileLocale(alias,registry);
        if(own(output,locale)||!(v===null||typeof v==='string'&&v.length<=(field.maxLength??20000))) bad('Invalid/duplicate localized custom value.');
        output[locale]=v;
    }return output;
}
export function validateProfileFieldValue(value:unknown,field:ProfileField,registry:PlaceProfileRegistry):any {
    if(value===null)return null;
    let valid=false;
    switch(field.type) {
        case 'text':valid=typeof value==='string'&&value.length<=(field.maxLength??20000);break;
        case 'number':valid=typeof value==='number'&&Number.isFinite(value)&&(field.min===undefined||value>=field.min)&&(field.max===undefined||value<=field.max);break;
        case 'date':valid=typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!value.startsWith('0000')&&
            Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;break;
        case 'enum':valid=typeof value==='string'&&Boolean(field.options?.some(o=>o.value===value));break;
        case 'link':
            if(typeof value==='string'&&value.length<=2048)try{const u=new URL(value);valid=u.protocol==='https:'&&!u.username&&!u.password&&!!u.hostname&&!/[\u0000-\u0020\\]/.test(value);}catch{}
            break;
        case 'media':
            keys(value,['assetId','alt'],'Media accepts a reference and alt text only.');
            valid=typeof value.assetId==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.assetId)&&
                typeof value.alt==='string'&&value.alt.length<=500;break;
        case 'localizedText':return localized(value,field,registry);
    }
    if(!valid)throw new PlaceContentError(400,'INVALID_CUSTOM_FIELD_VALUE',`Invalid ${field.type} value for ${field.id}.`);
    return JSON.parse(JSON.stringify(value));
}
const localeLimits:Record<string,number>={name:500,description:20000,locationDetail:2000};
function validateLocaleText(value:unknown):Record<string,string|null> {
    keys(value,Object.keys(localeLimits),'Locale supports name, description and locationDetail only.');
    const result:Record<string,string|null>={};
    for(const [field,v] of Object.entries(value)) {
        if(!(v===null||typeof v==='string'&&v.length<=localeLimits[field]))bad('Locale text exceeds its bound or is not text/null.');result[field]=v;
    }return result;
}
export function validateExtendedContent(value:unknown,registry:PlaceProfileRegistry):ExtendedContent {
    keys(value,['locales','custom'],'Extended content must be a locale/custom dictionary.');
    const result:ExtendedContent={locales:{},custom:{}};
    if(own(value,'locales')) {
        keys(value.locales,Object.keys(value.locales??{}),'Invalid locale dictionary.');
        for(const [alias,fields] of Object.entries(value.locales)) {
            const locale=resolveProfileLocale(alias,registry);
            if(own(LEGACY_LOCALE_FIELDS,locale))bad('Source locale values must use the legacy content writer.');
            if(own(result.locales,locale))bad('Duplicate locale alias in stored content.');
            result.locales[locale]=validateLocaleText(fields);
        }
    }
    if(own(value,'custom')) {
        if(!isProfileObject(value.custom))bad('Invalid custom dictionary.');
        for(const [id,v] of Object.entries(value.custom)) {
            const definition=registry.fields.find(f=>f.id===id);
            if(!definition)bad(`Unknown custom field ${id}.`);
            result.custom[id]=validateProfileFieldValue(v,definition,registry);
        }
    }
    if(Buffer.byteLength(JSON.stringify(result),'utf8')>PLACE_PROFILE_CAPABILITIES.limits.maxExtendedBytes)bad('Extended content exceeds its aggregate byte limit.');
    return result;
}
export function applyProfileChanges(overrides:Partial<PlaceContent>,extended:ExtendedContent,changes:Partial<PlaceContent>,
    extendedChanges:unknown,registry:PlaceProfileRegistry):{overrides:Partial<PlaceContent>;extended:ExtendedContent} {
    const flat=Object.keys(changes).length?validateContentChanges(changes):{};
    const result=validateExtendedContent(extended,registry);
    if(extendedChanges!==undefined) {
        keys(extendedChanges,['locales','custom'],'Unknown extended change section.');
        if(own(extendedChanges,'locales')) {
            if(!isProfileObject(extendedChanges.locales))bad('Invalid locale changes.');
            const destinations=new Set<string>();
            for(const [alias,fields] of Object.entries(extendedChanges.locales)) {
                const locale=resolveProfileLocale(alias,registry),values=validateLocaleText(fields);
                for(const [field,v] of Object.entries(values)) {
                    const path=`${locale}.${field}`;
                    if(destinations.has(path))bad('Duplicate locale destination.');destinations.add(path);
                    if(own(LEGACY_LOCALE_FIELDS,locale)) {
                        const legacy=LEGACY_LOCALE_FIELDS[locale][field];
                        if(own(flat,legacy))bad('Duplicate legacy and locale destination.');flat[legacy]=v;
                    } else result.locales[locale]={...result.locales[locale],[field]:v};
                }
            }
        }
        if(own(extendedChanges,'custom')) {
            const partial=validateExtendedContent({custom:extendedChanges.custom},registry).custom;
            for(const [id,v] of Object.entries(partial)) {
                const field=registry.fields.find(f=>f.id===id)!;
                result.custom[id]=field.type==='localizedText'&&v!==null?{...(result.custom[id]??{}),...v}:v;
            }
        }
    }
    return {overrides:{...overrides,...flat},extended:validateExtendedContent(result,registry)};
}
export function assertRegistryCompatible(previous:PlaceProfileRegistry,next:PlaceProfileRegistry,stored:ExtendedContent[]) {
    const conflict=()=>{throw new PlaceContentError(409,'REGISTRY_CONTENT_CONFLICT','Registry change conflicts with existing saved content or field types.');};
    for(const field of previous.fields) {
        const replacement=next.fields.find(f=>f.id===field.id);
        if(replacement&&replacement.type!==field.type)conflict();
    }
    // Keep even explicit clear markers readable; remove via audited reconciliation first.
    for(const extended of stored)try{validateExtendedContent(extended,next);}catch{conflict();}
}
const present=(value:unknown)=>value!==null&&value!==undefined&&(typeof value!=='string'||value.trim().length>0);
export function placeProfileCompleteness(effective:Partial<PlaceContent>,extended:ExtendedContent,registry:PlaceProfileRegistry) {
    const locales:Record<string,{complete:number;total:number;missing:string[]}>={};let complete=0;
    for(const locale of registry.locales) {
        const fields=LEGACY_LOCALE_FIELDS[locale.code];
        const values=fields?Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,effective[v]])):extended.locales[locale.code]??{};
        const missing=Object.keys(localeLimits).filter(k=>!present(values[k]));
        locales[locale.code]={complete:3-missing.length,total:3,missing};complete+=3-missing.length;
    }
    const missing:string[]=[];
    for(const field of registry.fields) {
        const value=extended.custom[field.id];
        const filled=field.type==='localizedText'?present(value?.[registry.defaultLocale]):present(value);
        if(filled)complete++;else if(field.required)missing.push(`custom.${field.id}`);
    }
    return {required:registry.fields.filter(f=>f.required).length,total:registry.locales.length*3+registry.fields.length,complete,missing,locales};
}
export function resolveProfileText(effective:Partial<PlaceContent>,extended:ExtendedContent,registry:PlaceProfileRegistry,
    requested:string,field:'name'|'description'|'locationDetail') {
    if(!own(localeLimits,field))bad('Unknown localized profile field.');
    const requestedLocale=resolveProfileLocale(requested,registry),seen=new Set<string>();
    let locale:string|null=requestedLocale;
    while(locale!==null) {
        if(seen.has(locale))bad('Locale fallback cycle.');seen.add(locale);
        const mapping=LEGACY_LOCALE_FIELDS[locale];
        const values=mapping?effective:extended.locales[locale]??{},key=mapping?mapping[field]:field;
        if(own(values,key))return {value:values[key]??null,requestedLocale,resolvedLocale:locale,inherited:locale!==requestedLocale};
        locale=registry.locales.find(l=>l.code===locale)?.fallback??null;
    }
    return {value:null,requestedLocale,resolvedLocale:null,inherited:false};
}
