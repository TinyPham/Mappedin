import assert from 'node:assert/strict';
import test from 'node:test';
import {validateProviderProfile} from './providerRegistry';

test('provider configuration accepts only named sources and secret references',()=>{
    const input={key:'parking-feed',name:'Smart Parking',transport:'webhook',secretRef:'parking/webhook',active:true};
    assert.deepEqual(validateProviderProfile(input),input);
    assert.throws(()=>validateProviderProfile({...input,password:'secret'}));
    assert.throws(()=>validateProviderProfile({...input,secretRef:''}));
    assert.throws(()=>validateProviderProfile({...input,key:'parking feed'}));
});

test('fixture providers need no secret and cannot carry arbitrary configuration',()=>{
    const input={key:'parking-fixture',name:'Parking fixture',transport:'fixture',secretRef:null,active:true};
    assert.deepEqual(validateProviderProfile(input),input);
    assert.throws(()=>validateProviderProfile({...input,secretRef:'not-needed'}));
    assert.throws(()=>validateProviderProfile({...input,transport:'shell'}));
});
