import test from 'node:test';
import assert from 'node:assert/strict';
import {validateContentPatch} from './placeContentModel';

function model():any {
    let api:any={};try{api=require('./placeProfileRegistryModel');}catch(e:any){if(e.code!=='MODULE_NOT_FOUND')throw e;}
    assert.equal(typeof api.validateProfileRegistry,'function','Data registry validator must exist');return api;
}
function advanced() {
    const m=model(),registry=structuredClone(m.DEFAULT_PLACE_PROFILE_REGISTRY);
    registry.locales.push({code:'fr',label:'Français',aliases:['fr-fr'],fallback:'en',font:'system',direction:'ltr',sdkLocale:null});
    registry.fields=[{id:'notes',label:'Notes',type:'text',required:false,maxLength:50},
        {id:'wait',label:'Wait',type:'number',required:true,min:0,max:100},
        {id:'day',label:'Day',type:'date',required:false},
        {id:'kind',label:'Kind',type:'enum',required:false,options:[{value:'a',label:'A'}]},
        {id:'website',label:'Website',type:'link',required:false},
        {id:'photo',label:'Photo',type:'media',required:false},
        {id:'welcome',label:'Welcome',type:'localizedText',required:false,maxLength:100}];
    return {m,registry:m.validateProfileRegistry(registry)};
}
test('registry is dynamic data; all five source locales, vi/vn alias and safe capabilities are explicit',()=>{
    const {m,registry}=advanced();
    assert.equal(registry.locales.length,6);assert.equal(m.resolveProfileLocale('vn',registry),'vi');
    assert.equal(m.resolveProfileLocale('fr-fr',registry),'fr');
    assert.deepEqual(m.PLACE_PROFILE_CAPABILITIES.sdkLocales,[]);
    assert.deepEqual(m.validateProfileRegistry(JSON.parse(JSON.stringify(registry))),registry);
});
test('registry rejects executable configuration, alias ambiguity, unsafe fonts, fallback cycles, deletion of seeded locale and bad field schemas',()=>{
    const {m,registry}=advanced();
    for(const edit of [(r:any)=>r.renderer='evil()', (r:any)=>r.locales[5].font='https://evil/font',
        (r:any)=>r.locales[5].aliases=['vn'],(r:any)=>r.locales[1].fallback='vi',
        (r:any)=>r.locales=r.locales.filter((l:any)=>l.code!=='vi'),
        (r:any)=>r.fields[0].id='__proto__',(r:any)=>r.fields[0].type='javascript',
        (r:any)=>r.fields[0].maxLength=1000000,(r:any)=>r.locales[0].sdkLocale='vi']) {
        const copy=structuredClone(registry);edit(copy);assert.throws(()=>m.validateProfileRegistry(copy),(e:any)=>e.status===400);
    }
});
test('typed values reject invalid dates/numbers/enums/URLs/media and unsafe dictionaries',()=>{
    const {m,registry}=advanced();
    const valid={locales:{fr:{name:'Bonjour',description:null}},custom:{notes:'text',wait:0,day:'2028-02-29',kind:'a',
        website:'https://example.com/path',photo:{assetId:'asset-1',alt:'Picture'},welcome:{vi:'Chào',fr:null}}};
    assert.deepEqual(m.validateExtendedContent(valid,registry),valid);
    for(const patch of [{wait:Infinity},{wait:'1'},{wait:-1},{day:'2026-02-29'},{day:'2026-13-01'},
        {kind:'b'},{website:'javascript:alert(1)'},{website:'https://user:secret@example.com'},
        {photo:{assetId:'../secret',alt:''}},{photo:{assetId:'safe',url:'https://evil'}},
        {welcome:{unknown:'hi'}},{notes:'x'.repeat(51)},{unknown:'x'}])
        assert.throws(()=>m.validateExtendedContent({locales:{},custom:patch},registry),(e:any)=>e.status===400);
    assert.throws(()=>m.validateExtendedContent(JSON.parse('{"locales":{},"custom":{"__proto__":"bad"}}'),registry));
});
test('seed aliases use legacy writer only; extended null/omission and localizedText partial merge are preserved',()=>{
    const {m,registry}=advanced();
    const result=m.applyProfileChanges({EN:'old'},{locales:{fr:{name:'old',description:'keep'}},custom:{welcome:{vi:'Xin',fr:'Bonjour'}}},
        {Phone:null},{locales:{vn:{name:'Mới'},'fr-fr':{name:null}},custom:{welcome:{fr:null},wait:0}},registry);
    assert.deepEqual(result.overrides,{EN:'old',Phone:null,VN:'Mới'});
    assert.deepEqual(result.extended,{locales:{fr:{name:null,description:'keep'}},custom:{welcome:{vi:'Xin',fr:null},wait:0}});
    assert.throws(()=>m.applyProfileChanges({}, {locales:{},custom:{}},{VN:'x'}, {locales:{vi:{name:'y'}}},registry));
    assert.throws(()=>m.validateExtendedContent({locales:{vi:{name:'second writer'}},custom:{}},registry));
});
test('registry deletion/type change with saved values fails; completeness reports required missing and five legacy locales',()=>{
    const {m,registry}=advanced();
    const stored={locales:{fr:{name:'saved'}},custom:{notes:'saved'}};
    const removed=structuredClone(registry);removed.fields=removed.fields.filter((f:any)=>f.id!=='notes');
    assert.throws(()=>m.assertRegistryCompatible(registry,removed,[stored]),(e:any)=>e.status===409);
    const type=structuredClone(registry);type.fields[0].type='number';delete type.fields[0].maxLength;
    assert.throws(()=>m.assertRegistryCompatible(registry,type,[stored]),(e:any)=>e.status===409);
    const completeness=m.placeProfileCompleteness({VN:'Việt',EN:'English'},stored,registry);
    assert.ok(completeness.missing.includes('custom.wait'));assert.equal(completeness.required,1);
    assert.equal(completeness.locales.vi.complete,1);assert.equal(completeness.locales.fr.complete,1);
});
test('legacy PATCH remains compatible; extension-only PATCH needs registry CAS and rejects empty mutation',()=>{
    assert.deepEqual(validateContentPatch({expectedRevision:0,expectedBaseHash:'a'.repeat(64),changes:{VN:null}}),
        {expectedRevision:0,expectedBaseHash:'a'.repeat(64),changes:{VN:null}});
    const patch:any={expectedRevision:1,expectedBaseHash:'a'.repeat(64),expectedRegistryRevision:2,extendedChanges:{custom:{wait:0}}};
    assert.deepEqual(validateContentPatch(patch),{...patch,changes:{}});
    assert.deepEqual(validateContentPatch({...patch,changes:{}}),{...patch,changes:{}});
    assert.throws(()=>validateContentPatch({...patch,expectedRegistryRevision:undefined}));
    assert.throws(()=>validateContentPatch({...patch,extendedChanges:{}}));
});
test('declared fallback resolves with provenance; own null/empty stops inheritance; vn alias uses source projection',()=>{
    const {m,registry}=advanced();
    assert.equal(typeof m.resolveProfileText,'function');
    assert.deepEqual(m.resolveProfileText({EN:'English',VN:'Việt'},{locales:{},custom:{}},registry,'fr','name'),
        {value:'English',requestedLocale:'fr',resolvedLocale:'en',inherited:true});
    assert.deepEqual(m.resolveProfileText({VN:'Việt'},{locales:{},custom:{}},registry,'vn','name'),
        {value:'Việt',requestedLocale:'vi',resolvedLocale:'vi',inherited:false});
    for(const value of [null,''])assert.deepEqual(m.resolveProfileText({EN:'English'},{locales:{fr:{name:value}},custom:{}},registry,'fr','name'),
        {value,requestedLocale:'fr',resolvedLocale:'fr',inherited:false});
    assert.throws(()=>m.resolveProfileText({}, {locales:{},custom:{}},registry,'unknown','name'));
});
test('transactional shared content helpers and profile registry persistence are exported',()=>{
    const core=require('./placeContentRepository');
    for(const name of ['withPlaceContentTransaction','loadPlaceContentState','writePlaceContentState','patchPlaceContentInTransaction','preparePlaceContentPatch','projectPlaceContentState'])
        assert.equal(typeof core[name],'function',`${name} must support atomic workflow reuse`);
    let registry:any={};try{registry=require('./placeProfileRegistry');}catch(e:any){if(e.code!=='MODULE_NOT_FOUND')throw e;}
    assert.equal(typeof registry.readPlaceProfileRegistry,'function');assert.equal(typeof registry.putPlaceProfileRegistry,'function');
});
test('registry and extended documents have aggregate bounds across individually valid fields',()=>{
    const {m,registry}=advanced();
    const huge=structuredClone(registry);huge.fields=[];
    for(let i=0;i<128;i++)huge.fields.push({id:`enum_${i}`,label:'E',type:'enum',required:false,
        options:Array.from({length:100},(_,n)=>({value:`option_${n}`,label:'x'.repeat(200)}))});
    assert.throws(()=>m.validateProfileRegistry(huge),(e:any)=>e.status===400);
    const large=structuredClone(registry);large.fields=Array.from({length:80},(_,n)=>({id:`text_${n}`,label:'Text',type:'text',required:false,maxLength:20000}));
    const validRegistry=m.validateProfileRegistry(large);
    assert.throws(()=>m.validateExtendedContent({locales:{},custom:Object.fromEntries(large.fields.map((f:any)=>[f.id,'x'.repeat(20000)]))},validRegistry),(e:any)=>e.status===400);
});
test('pure mutation preparation checks registry/revision/source CAS before merging and never mutates the original state',()=>{
    const {m,registry}=advanced(),core=require('./placeContentRepository');
    const state:any={sourceArtifactId:'11111111-1111-4111-8111-111111111111',savedBaseHash:null,sourceDrift:false,
        overrides:{},extended:{locales:{},custom:{}},view:{revision:0,baseHash:'a'.repeat(64),registryRevision:2,registry}};
    const original=structuredClone(state);
    const body={expectedRevision:0,expectedBaseHash:'a'.repeat(64),expectedRegistryRevision:2,extendedChanges:{locales:{vn:{name:'Việt'}},custom:{wait:0}}};
    const proposal=core.preparePlaceContentPatch(state,body);
    assert.deepEqual(proposal.overrides,{VN:'Việt'});assert.deepEqual(proposal.extended,{locales:{},custom:{wait:0}});
    assert.deepEqual(state,original);
    for(const [key,value,code] of [['expectedRevision',1,'CONTENT_REVISION_CONFLICT'],['expectedBaseHash','b'.repeat(64),'SOURCE_CONTENT_DRIFT'],['expectedRegistryRevision',1,'REGISTRY_REVISION_CONFLICT']])
        assert.throws(()=>core.preparePlaceContentPatch(state,{...body,[key]:value}),(e:any)=>e.code===code);
    assert.throws(()=>core.preparePlaceContentPatch({...state,sourceDrift:true},body),(e:any)=>e.code==='SOURCE_CONTENT_DRIFT');
});
