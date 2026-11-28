import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {projectCategoryChange,validateCategoryChange,validateCategoryDocument,type CategoryDraftData,type CategoryEvidence} from './categoryPlanningModel';

const groupId=randomUUID();
const childId=randomUUID();
const names={vi:'Dịch vụ',en:'Services',zh:'服務',ja:null,ko:null};
const group:CategoryDraftData={kind:'group',legacyId:null,parent:null,names,displayOrder:0,iconRef:null,templateFieldIds:[]};
const child:CategoryDraftData={...group,kind:'subcategory',parent:{kind:'legacy',id:7},templateFieldIds:['website']};
const evidence:CategoryEvidence={
    legacyGroups:[{id:7,names,displayOrder:1,iconRef:null,childCount:1}],
    legacySubcategories:[{id:7,categoryId:7,names,displayOrder:0,iconRef:null,placeCount:2}],
    profileFields:[{id:'website',label:'Website',type:'link'}]
};
const create=(id:string,data:CategoryDraftData)=>validateCategoryChange({action:'create',id,data});
const code=(expected:string)=>(error:unknown)=>typeof error==='object'&&error!==null&&'code' in error&&error.code===expected;

test('preserves legacy namespaces, explicit labels, sort order and safe icon references',()=>{
    const proposedGroup=projectCategoryChange([],create(groupId,{...group,legacyId:7}),evidence);
    const data={...child,legacyId:7,iconRef:'Dịch vụ/Thông tin.png',displayOrder:-1};
    const proposedChild=projectCategoryChange(proposedGroup.drafts,create(childId,data),evidence);
    assert.deepEqual(proposedChild.after,{id:childId,...data,archived:false});
    assert.equal(proposedChild.before,null);
    assert.equal(proposedGroup.drafts.length,1);
    assert.equal(evidence.legacySubcategories[0].names.vi,'Dịch vụ');
    assert.deepEqual(validateCategoryDocument(proposedChild.drafts),proposedChild.drafts);
});

test('rejects assignment, unknown fields, missing translations, unsafe icon paths and invalid templates',()=>{
    for(const bad of [
        {...group,placeIds:[]}, {...group,names:{vi:'Dịch vụ'}}, {...group,names:{...names,vi:'   '}},
        {...group,iconRef:'../logo.png'}, {...group,iconRef:'https://other/logo.png'},
        {...group,iconRef:'img/%2e%2e/logo.png'}, {...group,iconRef:'img\\logo.png'},
        {...group,templateFieldIds:['website']}, {...child,templateFieldIds:['website','website']},
        {...group,displayOrder:1.25}
    ]) assert.throws(()=>create(groupId,bad as CategoryDraftData),code('WP10_INVALID_CHANGE'));
    assert.throws(()=>projectCategoryChange([],create(childId,{...child,templateFieldIds:['missing']}),evidence),
        code('WP10_UNKNOWN_TEMPLATE_FIELD'));
});

test('requires existing parents and checks the immutable origin of a proposal',()=>{
    assert.throws(()=>projectCategoryChange([],create(childId,{...child,parent:{kind:'legacy',id:8}}),evidence),
        code('WP10_PARENT_REQUIRED'));
    assert.throws(()=>projectCategoryChange([],create(childId,{...child,legacyId:7,parent:{kind:'draft',id:groupId}}),evidence),
        code('WP10_LEGACY_MISMATCH'));
    const draft=projectCategoryChange([],create(childId,{...child,legacyId:7}),evidence).drafts;
    assert.throws(()=>projectCategoryChange(draft,create(groupId,{...child,legacyId:7}),evidence),code('WP10_DUPLICATE_LEGACY_DRAFT'));
    const update=validateCategoryChange({action:'update',id:childId,data:{...child,legacyId:null}});
    assert.throws(()=>projectCategoryChange(draft,update,evidence),code('WP10_IMMUTABLE_IDENTITY'));
});

test('keeps archived draft history and blocks archiving groups with active draft children',()=>{
    const a=projectCategoryChange([],create(groupId,group),evidence);
    const b=projectCategoryChange(a.drafts,create(childId,{...child,parent:{kind:'draft',id:groupId}}),evidence);
    const archive=(id:string)=>validateCategoryChange({action:'archive',id});
    assert.throws(()=>projectCategoryChange(b.drafts,archive(groupId),evidence),code('WP10_GROUP_HAS_CHILDREN'));
    const c=projectCategoryChange(b.drafts,archive(childId),evidence);
    const d=projectCategoryChange(c.drafts,archive(groupId),evidence);
    assert.deepEqual(d.drafts.map(({id,archived})=>({id,archived})),[{id:groupId,archived:true},{id:childId,archived:true}]);
    assert.throws(()=>validateCategoryDocument(b.drafts.slice(1)),code('WP10_INVALID_DOCUMENT'));
});

test('maintains stable draft ID and rejects no-op updates and immutable parent changes',()=>{
    const data={...child,legacyId:7};
    const before=projectCategoryChange([],create(childId,data),evidence);
    const edit=(patch:Partial<CategoryDraftData>)=>validateCategoryChange({action:'update',id:childId,data:{...data,...patch}});
    const updated=projectCategoryChange(before.drafts,edit({names:{...names,ko:'서비스'}}),evidence);
    assert.equal(updated.after.id,childId);
    assert.equal(updated.after.names.ko,'서비스');
    assert.throws(()=>projectCategoryChange(before.drafts,edit({}),evidence),code('WP10_NO_CHANGES'));
    assert.throws(()=>projectCategoryChange(before.drafts,edit({parent:{kind:'legacy',id:8}}),evidence),code('WP10_IMMUTABLE_IDENTITY'));
});

test('allows changing the parent of a new subcategory draft without touching the legacy hierarchy',()=>{
    const a=projectCategoryChange([],create(groupId,group),evidence);
    const b=projectCategoryChange(a.drafts,create(childId,child),evidence);
    const change=validateCategoryChange({action:'update',id:childId,data:{...child,parent:{kind:'draft',id:groupId}}});
    const result=projectCategoryChange(b.drafts,change,evidence);
    assert.equal(result.after.id,childId);
    assert.deepEqual(result.before.parent,{kind:'legacy',id:7});
    assert.deepEqual(result.after.parent,{kind:'draft',id:groupId});
    assert.equal(evidence.legacySubcategories[0].categoryId,7);
});
