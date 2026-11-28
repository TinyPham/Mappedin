import test from 'node:test';
import assert from 'node:assert/strict';
import {measureDbRead} from './dbDiagnostics';

test('slow successful reads report elapsed time without changing their result',async()=>{
 const value={recordset:[1]},logged:any[]=[];let n=0;
 assert.equal(await measureDbRead({},'flights.acis-list',async()=>{n=2500;return value;},
  {now:()=>n,log:x=>logged.push(x)}),value);
 assert.equal(logged[0].event,'database-read-slow');
 assert.equal(logged[0].elapsedMs,2500);
 assert.equal(logged[0].operation,'flights.acis-list');
 assert.equal(await measureDbRead({},'flights.acis-list',async()=>{n+=2500;return value;},
  {now:()=>n,log:()=>{throw Error('logger failed');}}),value);
});

test('successful reads preserve the value and do not add log noise',async()=>{
 const value={recordset:[1]},logged:unknown[]=[];
 assert.equal(await measureDbRead({},'models.SP_GetAllModels',async()=>value,{log:x=>logged.push(x)}),value);
 assert.equal(logged.length,0);
});
test('pool acquisition timeout includes bounded pool state, stage and elapsed time without credentials',async()=>{
 const error=Object.assign(Error('password=private; operation timed out for an unknown reason'),{name:'TimeoutError'});
 const logged:any[]=[];let n=100;
 const pool={connected:true,healthy:false,size:10,available:0,borrowed:10,pending:3,
  config:{password:'secret',requestTimeout:30000,connectionTimeout:30000,pool:{max:10}}};
 await assert.rejects(measureDbRead(pool,'init-data.SP_GetInitialData',async()=>{n=30100;throw error;},{now:()=>n,log:x=>logged.push(x)}),e=>e===error);
 assert.equal(logged[0].kind,'pool-acquire-timeout');assert.equal(logged[0].elapsedMs,30000);
 assert.equal(logged[0].pool.pending,3);assert.equal(logged[0].operation,'init-data.SP_GetInitialData');
 assert.doesNotMatch(JSON.stringify(logged),/password|private|secret/);
});
test('cancel timeout is distinguished from the original request deadline and query failures',async()=>{
 for(const [error,kind] of [[Object.assign(Error('Failed to cancel request in 5000ms'),{code:'ETIMEOUT'}),'request-cancel-timeout'],
  [Object.assign(Error('Timeout: request failed'),{code:'ETIMEOUT'}),'request-timeout'],
  [Object.assign(Error('SQL failure'),{code:'EREQUEST'}),'query-failure']] as const){
  const logged:any[]=[];
  await assert.rejects(measureDbRead({},'models.SP_GetAllModels',async()=>{throw error;},{log:x=>logged.push(x)}));
  assert.equal(logged[0].kind,kind);assert.equal(logged[0].code,error.code);
 }
});
test('diagnostic logging failure cannot replace the original SQL failure',async()=>{
 const error=Error('SQL failed');
 await assert.rejects(measureDbRead({},'init-data.colors',async()=>{throw error;},{log:()=>{throw Error('logger failed');}}),e=>e===error);
});
