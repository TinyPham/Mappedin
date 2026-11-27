import {PlaceReadError} from '../places/placeRepository';
import {hashJson,uuid} from '../releases/manifest';

const locales=['vi','en','zh','ja','ko'] as const;
type Names=Record<typeof locales[number],string|null>;
type Parent={kind:'legacy';id:number}|{kind:'draft';id:string};
type CategoryMetadata={names:Names;displayOrder:number|null;iconRef:string|null};
export type CategoryDraftData=CategoryMetadata&{
    kind:'group'|'subcategory';legacyId:number|null;parent:Parent|null;
    displayOrder:number;templateFieldIds:string[];
};
export type CategoryDraft=CategoryDraftData&{id:string;archived:boolean};
type CategoryChange={action:'create'|'update';id:string;data:CategoryDraftData}|{action:'archive';id:string};
export type CategoryEvidence={
    legacyGroups:(CategoryMetadata&{id:number;childCount:number})[];
    legacySubcategories:(CategoryMetadata&{id:number;categoryId:number;placeCount:number})[];
    profileFields:{id:string;label:string;type:string}[];
};

const dataKeys=['kind','legacyId','parent','names','displayOrder','iconRef','templateFieldIds'];
const maximumDrafts=500;
type Fail=(message:string)=>never;
const invalidChange:Fail=message=>{throw new PlaceReadError(400,'WP10_INVALID_CHANGE',message);};
const invalidDocument:Fail=message=>{throw new PlaceReadError(409,'WP10_INVALID_DOCUMENT',message);};
const conflict=(code:string,message:string):never=>{throw new PlaceReadError(409,code,message);};

function readRecord(value:unknown,keys:readonly string[],fail:Fail):Record<string,unknown> {
    if (!value||typeof value!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(value))||
        Reflect.ownKeys(value).length!==keys.length||!keys.every(key=>{
            const property=Object.getOwnPropertyDescriptor(value,key);
            return property?.enumerable===true&&'value' in property;
        })) fail(`Expected fields: ${keys.join(', ')}.`);
    return value as Record<string,unknown>;
}

function readId(value:unknown,fail:Fail):string {
    try {return uuid(value);} catch {return fail('A draft UUID is required.');}
}

function readLegacyId(value:unknown,fail:Fail):number {
    if (typeof value!=='number'||!Number.isInteger(value)||value<1||value>2147483647) fail('Invalid legacy category ID.');
    return value as number;
}

function readParent(value:unknown,fail:Fail):Parent {
    const {kind,id}=readRecord(value,['kind','id'],fail);
    if (kind==='legacy') return {kind,id:readLegacyId(id,fail)};
    if (kind==='draft') return {kind,id:readId(id,fail)};
    return fail('A legacy or draft group is required.');
}

function readNames(value:unknown,fail:Fail):Names {
    const record=readRecord(value,locales,fail);
    for (const locale of locales) {
        const name=record[locale];
        if (locale!=='vi'&&name===null) continue;
        if (typeof name!=='string'||!name.trim()||name.length>200) fail(`Invalid ${locale} name.`);
    }
    return Object.fromEntries(locales.map(locale=>[locale,record[locale]])) as Names;
}

function readIconRef(value:unknown,fail:Fail):string|null {
    if (value===null) return null;
    if (typeof value!=='string'||value.length>500||/[\u0000-\u001f\u007f\\:%?#]/.test(value)||
        value.split('/').some(segment=>!segment||segment!==segment.trim()||segment==='.'||segment==='..')) {
        fail('Icon reference must be a relative path.');
    }
    return value as string;
}

function readData(value:Record<string,unknown>,fail:Fail):CategoryDraftData {
    const {kind,legacyId,parent,names,displayOrder,iconRef,templateFieldIds}=value;
    if (kind!=='group'&&kind!=='subcategory') return fail('Invalid category type.');
    if (typeof displayOrder!=='number'||!Number.isInteger(displayOrder)||displayOrder< -2147483648||displayOrder>2147483647) {
        return fail('Display order must be a signed 32-bit integer.');
    }
    if (!Array.isArray(templateFieldIds)||templateFieldIds.length>128||new Set(templateFieldIds).size!==templateFieldIds.length||
        Array.from(templateFieldIds).some(id=>typeof id!=='string'||!/^[a-z][a-z0-9_]{0,63}$/.test(id))) {
        return fail('Template requires distinct custom field IDs.');
    }
    if (kind==='group'&&(parent!==null||templateFieldIds.length)) return fail('Only subcategories can have a parent and a template.');
    return {kind,legacyId:legacyId===null?null:readLegacyId(legacyId,fail),parent:kind==='group'?null:readParent(parent,fail),
        names:readNames(names,fail),displayOrder,iconRef:readIconRef(iconRef,fail),templateFieldIds:[...templateFieldIds]};
}

export function validateCategoryChange(value:unknown):CategoryChange {
    const action=value&&typeof value==='object'?Object.getOwnPropertyDescriptor(value,'action')?.value:undefined;
    if (action==='archive') {
        const {id}=readRecord(value,['action','id'],invalidChange);
        return {action,id:readId(id,invalidChange)};
    }
    if (action!=='create'&&action!=='update') return invalidChange('Invalid category operation.');
    const {id,data}=readRecord(value,['action','id','data'],invalidChange);
    return {action,id:readId(id,invalidChange),data:readData(readRecord(data,dataKeys,invalidChange),invalidChange)};
}

export function validateCategoryDocument(value:unknown):CategoryDraft[] {
    if (!Array.isArray(value)||value.length>maximumDrafts) return invalidDocument('Invalid draft collection.');
    const ids=new Map<string,CategoryDraft>();
    const origins=new Set<string>();
    for (const item of value) {
        const input=readRecord(item,[...dataKeys,'id','archived'],invalidDocument);
        const id=readId(input.id,invalidDocument);
        if (ids.has(id)||typeof input.archived!=='boolean') return invalidDocument('Invalid draft identity or archive state.');
        const data=readData(input,invalidDocument);
        const origin=data.legacyId===null?null:`${data.kind}:${data.legacyId}`;
        if (!input.archived&&origin) {
            if (origins.has(origin)) return invalidDocument('Duplicate active legacy proposal.');
            origins.add(origin);
        }
        ids.set(id,{id,...data,archived:input.archived});
    }
    for (const draft of ids.values()) {
        if (draft.parent?.kind!=='draft') continue;
        const parent=ids.get(draft.parent.id);
        if (parent?.kind!=='group'||(!draft.archived&&parent.archived)) return invalidDocument('Invalid draft group reference.');
    }
    return [...ids.values()];
}

function validateReferences(data:CategoryDraftData,drafts:CategoryDraft[],evidence:CategoryEvidence) {
    if (data.legacyId!==null) {
        const originals=data.kind==='group'?evidence.legacyGroups:evidence.legacySubcategories;
        const original=originals.find(item=>item.id===data.legacyId);
        if (!original||('categoryId' in original&&(data.parent?.kind!=='legacy'||data.parent.id!==original.categoryId))) {
            conflict('WP10_LEGACY_MISMATCH','The legacy row or its original group does not match the proposal.');
        }
    }
    const parent=data.parent;
    if (parent&&(parent.kind==='legacy'?!evidence.legacyGroups.some(group=>group.id===parent.id):
        !drafts.some(group=>group.id===parent.id&&group.kind==='group'&&!group.archived))) {
        conflict('WP10_PARENT_REQUIRED','The selected group is unavailable.');
    }
    if (data.templateFieldIds.some(id=>!evidence.profileFields.some(field=>field.id===id))) {
        conflict('WP10_UNKNOWN_TEMPLATE_FIELD','A selected custom field is no longer available.');
    }
}

export function projectCategoryChange(drafts:CategoryDraft[],change:CategoryChange,evidence:CategoryEvidence) {
    const before=drafts.find(draft=>draft.id===change.id)??null;
    let after:CategoryDraft;
    if (change.action==='archive') {
        if (!before||before.archived) return conflict('WP10_DRAFT_UNAVAILABLE','An active draft is required.');
        if (drafts.some(child=>!child.archived&&child.parent?.kind==='draft'&&child.parent.id===before.id)) {
            return conflict('WP10_GROUP_HAS_CHILDREN','Archive active draft subcategories before archiving the group.');
        }
        after={...before,archived:true};
    } else {
        const {data}=change;
        if (change.action==='create') {
            if (before) return conflict('WP10_DRAFT_ID_IN_USE','Draft ID already exists.');
            if (drafts.length>=maximumDrafts) return conflict('WP10_DRAFT_LIMIT','The category planning limit is 500 drafts.');
        } else {
            if (!before||before.archived) return conflict('WP10_DRAFT_UNAVAILABLE','An active draft is required.');
            const legacyParentChanged=before.legacyId!==null&&hashJson(before.parent)!==hashJson(data.parent);
            if (before.kind!==data.kind||before.legacyId!==data.legacyId||legacyParentChanged) {
                return conflict('WP10_IMMUTABLE_IDENTITY','The draft type, legacy origin and legacy parent cannot be changed.');
            }
        }
        validateReferences(data,drafts,evidence);
        if (data.legacyId!==null&&drafts.some(item=>item.id!==change.id&&!item.archived&&
            item.legacyId===data.legacyId&&item.kind===data.kind)) {
            return conflict('WP10_DUPLICATE_LEGACY_DRAFT','This legacy row already has an active proposal.');
        }
        after={id:change.id,...data,archived:false};
        if (before&&hashJson(before)===hashJson(after)) return conflict('WP10_NO_CHANGES','No category draft fields changed.');
    }
    return {before,after,drafts:before?drafts.map(item=>item.id===after.id?after:item):[...drafts,after]};
}
