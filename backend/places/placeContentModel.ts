import {createHash} from 'node:crypto';

// Legacy text projection stays stable alongside the additive profile registry.
// Limits are API limits for the additive JSON store, not legacy column sizes.
export const PLACE_CONTENT_LIMITS: Readonly<Record<string,number>> = Object.freeze({
    VN:500,EN:500,ZH:500,JA:500,KO:500,
    InformationVI:20000,InformationEN:20000,InformationZH:20000,InformationJA:20000,InformationKO:20000,
    LocationDetail_VN:2000,LocationDetail_EN:2000,LocationDetail_ZH:2000,LocationDetail_JA:2000,LocationDetail_KO:2000,
    Phone:200,OpeningHours:2000
});
export type PlaceContent = Record<string,string|null>;
export class PlaceContentError extends Error {
    constructor(public status:number,public code:string,message:string) {super(message);}
}
const own=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);
const object=(value:unknown):value is Record<string,unknown>=>value!==null && typeof value==='object' &&
    !Array.isArray(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value));

export function projectPlaceContent(row:Record<string,unknown>):PlaceContent {
    const content:PlaceContent={};
    for(const field of Object.keys(PLACE_CONTENT_LIMITS)) {
        const value=row[field]??null;
        if(value!==null && typeof value!=='string')
            throw new PlaceContentError(409,'INVALID_SOURCE_CONTENT','Source text has an invalid value.');
        content[field]=value as string|null;
    }
    return content;
}
export function hashPlaceContent(content:PlaceContent):string {
    const source=projectPlaceContent(content);
    return createHash('sha256').update(JSON.stringify(Object.fromEntries(
        Object.keys(source).sort().map(field=>[field,source[field]]))),'utf8').digest('hex');
}
export function validateContentChanges(value:unknown):Partial<PlaceContent> {
    if(!object(value) || !Object.keys(value).length)
        throw new PlaceContentError(400,'INVALID_CONTENT_CHANGES','A nonempty flat changes object is required.');
    const result:Partial<PlaceContent>={};
    for(const [field,text] of Object.entries(value)) {
        if(!own(PLACE_CONTENT_LIMITS,field))
            throw new PlaceContentError(400,'CONTENT_FIELD_NOT_ALLOWED',`Field ${field} is not editable.`);
        if(text!==null && (typeof text!=='string' || text.length>PLACE_CONTENT_LIMITS[field]))
            throw new PlaceContentError(400,'INVALID_CONTENT_VALUE',`${field} must be null or text of at most ${PLACE_CONTENT_LIMITS[field]} characters.`);
        result[field]=text as string|null;
    }
    return result;
}
export function applyContentChanges(source:PlaceContent,changes:Partial<PlaceContent>):PlaceContent {
    return {...source,...changes}; // Own explicit null clears; no truthy/fallback semantics.
}
export function validateContentPatch(value:unknown):{
    expectedRevision:number;expectedBaseHash:string;changes:Partial<PlaceContent>;expectedRegistryRevision?:number;extendedChanges?:unknown
} {
    if(!object(value) || Object.keys(value).some(key=>!['expectedRevision','expectedBaseHash','changes','expectedRegistryRevision','extendedChanges'].includes(key)) ||
        !Number.isInteger(value.expectedRevision) || (value.expectedRevision as number)<0 ||
        (value.expectedRevision as number)>=2147483647 || typeof value.expectedBaseHash!=='string' ||
        !/^[a-f0-9]{64}$/.test(value.expectedBaseHash))
        throw new PlaceContentError(400,'INVALID_CONTENT_PRECONDITION','expectedRevision and expectedBaseHash are required; only changes may be supplied.');
    const extension=own(value,'extendedChanges');
    if(own(value,'expectedRegistryRevision')&&(!Number.isInteger(value.expectedRegistryRevision)||(value.expectedRegistryRevision as number)<1))
        throw new PlaceContentError(400,'INVALID_REGISTRY_PRECONDITION','expectedRegistryRevision must be a positive integer.');
    if(extension&&(!own(value,'expectedRegistryRevision')||!object(value.extendedChanges)||
        !Object.values(value.extendedChanges).some(section=>object(section)&&Object.keys(section).length>0)))
        throw new PlaceContentError(400,'INVALID_EXTENDED_CHANGES','Extended changes require a registry revision and nonempty dictionaries.');
    const changes=extension&&(value.changes===undefined||object(value.changes)&&!Object.keys(value.changes).length)
        ?{}:validateContentChanges(value.changes);
    return {expectedRevision:value.expectedRevision as number,expectedBaseHash:value.expectedBaseHash,changes,
        ...(own(value,'expectedRegistryRevision')?{expectedRegistryRevision:value.expectedRegistryRevision as number}:{}),
        ...(extension?{extendedChanges:value.extendedChanges}:{})};
}
