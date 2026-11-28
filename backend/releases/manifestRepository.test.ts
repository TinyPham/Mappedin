import test from 'node:test';
import assert from 'node:assert/strict';
import {captureSnapshot} from './manifestRepository';
test('empty correlated SQL JSON is an empty collection, including optional categories/occupancy/restrictions',async()=>{
    const snapshot=await captureSnapshot({request:()=>({query:async(statement:string)=>({recordset:[statement.startsWith('SELECT COUNT')?{total:0}:{rowsJson:null}]})})} as any);
    assert.deepEqual(snapshot.taxonomy.assignments,[]);
    assert.deepEqual(snapshot.bindings.occupancy,[]);
    assert.deepEqual(snapshot.operations,[]);
});
test('authoritative places missing from stable registry fail closed instead of being omitted',async()=>{
    await assert.rejects(captureSnapshot({request:()=>({query:async(statement:string)=>({recordset:[
        statement.startsWith('SELECT COUNT')?{total:1}:{rowsJson:null}]})})} as any),(error:any)=>error.code==='INCOHERENT_SOURCE');
});
