import assert from 'node:assert/strict';
import test from 'node:test';
import {assertGalleryScope,canReplaceGallery,normalizePartnerPayload, partnerChange, scopedPartner, createTrialToken, tokenDigest,
    partnerBaseVersion, partnerBaseValue, assertPartnerBase, partnerRevisionMode} from './partnerPolicy';
import {createProposal, transitionProposal} from './governance';
const place='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',asset='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const target={kind:'place' as const,siteId:'default',partnerId:'partner',placeId:place};
const actor=scopedPartner('editor','active',target,[place,other],[place],[asset]);
test('intersects persistent grants with current partner ownership and checks media scope',()=>{
    const payload=normalizePartnerPayload('gallery',[{assetId:asset,revision:1}],place);
    assert.equal(createProposal(actor,{id:'p',target,baseRevision:0,change:partnerChange(payload)},1).state,'draft');
    assert.throws(()=>createProposal(actor,{id:'p',target:{...target,placeId:other},baseRevision:0,change:partnerChange(payload)},1),{code:'FORBIDDEN'});
    assert.throws(()=>createProposal(scopedPartner('editor','revoked',target,[place],[place],[asset]),{id:'p',target,baseRevision:0,change:partnerChange(payload)},1),{code:'FORBIDDEN'});
});
test('description payload is hashed with its kind and supports governance workflow',()=>{
    const payload=normalizePartnerPayload('description',{vi:' Mô tả '},place);
    assert.deepEqual(payload,{kind:'description',value:{vi:'Mô tả'}});
    const draft=createProposal(actor,{id:'p',target,baseRevision:0,change:partnerChange(payload)},1);
    const submitted=transitionProposal(draft,actor,{type:'submit',expectedRevision:1},{now:2,currentBaseRevision:0});
    assert.throws(()=>transitionProposal(submitted,{id:'staff',role:'reviewer',status:'active',siteIds:['default']},{type:'approve',expectedRevision:2},{now:3,currentBaseRevision:1,author:actor}),{code:'BASE_CHANGED'});
    assert.equal(transitionProposal(submitted,{id:'staff',role:'reviewer',status:'active',siteIds:['default']},{type:'approve',expectedRevision:2},{now:3,currentBaseRevision:0,author:actor}).state,'approved');
});
test('campaign proposal cannot smuggle another place',()=>{
    const campaign={name:'Sale',kind:'sale',startsAt:'2026-12-01T00:00:00Z',endsAt:'2026-12-02T00:00:00Z',placeIds:[place,other],channels:['web'],priority:1,sponsored:false,enabled:true};
    assert.throws(()=>normalizePartnerPayload('campaign',campaign,place),{code:'INVALID_INPUT'});
    assert.equal(normalizePartnerPayload('campaign',{...campaign,placeIds:[place]},place).kind,'campaign');
});
test('trial bearer tokens are random and only their digest is stored',()=>{
    const a=createTrialToken(),b=createTrialToken();assert.notEqual(a,b);assert.match(tokenDigest(a),/^[a-f0-9]{64}$/);assert.throws(()=>tokenDigest('guess'));
});
test('gallery replacement cannot delete assets outside the persistent grant',()=>{
    const current=[{assetId:asset,revision:1},{assetId:other,revision:2}];
    const replacement=normalizePartnerPayload('gallery',[],place);
    assert.equal(canReplaceGallery(current,[asset]),false);
    assert.throws(()=>assertGalleryScope(replacement,current,[asset]),{code:'GALLERY_SCOPE_CHANGED'});
    assert.doesNotThrow(()=>assertGalleryScope(replacement,current,[asset,other]));
    assert.doesNotThrow(()=>assertGalleryScope(normalizePartnerPayload('description',{vi:'Mô tả'},place),current,[asset]));
});
test('approval and application recheck current author and asset grants',()=>{
    const payload=normalizePartnerPayload('gallery',[{assetId:asset,revision:1}],place);
    const draft=createProposal(actor,{id:'p',target,baseRevision:0,change:partnerChange(payload)},1);
    const submitted=transitionProposal(draft,actor,{type:'submit',expectedRevision:1},{now:2,currentBaseRevision:0});
    const reviewer={id:'staff-1',role:'reviewer' as const,status:'active' as const,siteIds:['default']};
    const publisher={...reviewer,role:'publisher' as const};
    const noAssets=scopedPartner('editor','active',target,[place],[place],[]);
    assert.throws(()=>transitionProposal(submitted,reviewer,{type:'approve',expectedRevision:2},{now:3,currentBaseRevision:0,author:noAssets}),{code:'FORBIDDEN'});
    const approved=transitionProposal(submitted,reviewer,{type:'approve',expectedRevision:2},{now:3,currentBaseRevision:0,author:actor});
    const revoked=scopedPartner('editor','revoked',target,[place],[place],[asset]);
    assert.throws(()=>transitionProposal(approved,publisher,{type:'apply',expectedRevision:3},{now:4,currentBaseRevision:0,author:revoked}),{code:'FORBIDDEN'});
    assert.equal(transitionProposal(approved,publisher,{type:'apply',expectedRevision:3},{now:4,currentBaseRevision:0,author:actor}).state,'applied');
});
test('a source-only change invalidates the editor version and requires a reviewed way back to editing',()=>{
    const original={revision:4,sourceHash:'original'};
    const modified={...original,sourceHash:'modified'};
    const version=partnerBaseVersion(original);
    assert.doesNotThrow(()=>assertPartnerBase(original,4,version));
    assert.throws(()=>assertPartnerBase(modified,4,version),{code:'SOURCE_CHANGED'});
    assert.throws(()=>assertPartnerBase({...original,revision:5},4,version),{code:'BASE_CHANGED'});
    const proposal={state:'submitted' as const,baseRevision:4};
    assert.equal(partnerRevisionMode(proposal,modified),null);
    assert.equal(partnerRevisionMode({...proposal,state:'changes-requested'},modified),'edit');
    assert.equal(partnerRevisionMode({...proposal,state:'approved'},{...modified,revision:5}),'rebase');
    assert.equal(partnerRevisionMode({...proposal,state:'applied'},{...modified,revision:5}),null);
});
test('the saved comparison includes only the affected locale values and legacy-hours fallback',()=>{
    const current={profile:{},descriptions:{vi:'Existing',en:'English'},legacyHours:'9–5'};
    const description=normalizePartnerPayload('description',{vi:null,ja:'新規'},place);
    assert.deepEqual(partnerBaseValue(description,current),{vi:'Existing',ja:null});
    assert.deepEqual(partnerBaseValue(normalizePartnerPayload('opening-hours',null,place),current),{schedule:null,legacyHours:'9–5'});
});
