import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'browserctrl-storage-test-')));
process.env.BROWSERCTRL_HOME=path.join(root,'broker');
const {StorageManager,storagePaths}=await import('../src/storageSettings.js');
let count=0;
async function test(name,fn){await fn();count++;console.log(`ok ${name}`);}
const manager=new StorageManager();
await test('default storage preserves flows and automation journals',async()=>{
  assert.equal(manager.paths.flows,path.join(root,'broker','flows'));
  assert.equal(manager.paths.automations,path.join(root,'broker','automation-runs'));
});
await test('configuration requires explicit approval',async()=>{
  await assert.rejects(()=>manager.op('configure',{paths:{recordings:path.join(root,'new-recordings')}}),{code:'CONFIRMATION_REQUIRED'});
});
await test('reject relative broad and overlapping locations',async()=>{
  for(const value of ['relative','/',os.homedir(),process.env.BROWSERCTRL_HOME])await assert.rejects(()=>manager.op('configure',{paths:{recordings:value},confirmSensitive:true}));
  await assert.rejects(()=>manager.op('configure',{paths:{recordings:manager.paths.flows},confirmSensitive:true}),{code:'OVERLAPPING_STORAGE_PATHS'});
  await assert.rejects(()=>manager.op('configure',{paths:{recordings:path.join(manager.paths.flows,'nested')},confirmSensitive:true}),{code:'OVERLAPPING_STORAGE_PATHS'});
});
const record={id:'rec-test',name:'Fixture',stoppedAt:123,events:[{kind:'click'}]};
await test('completed archive is durable and identical retry is idempotent',async()=>{
  await manager.op('archive-recording',{recording:record});await manager.op('archive-recording',{recording:record});
  assert.deepEqual((await manager.op('get-recording',{recordingId:record.id})).recording,record);
  assert.equal((await manager.op('list-recordings')).recordings.length,1);
});
await test('archives reject path traversal active recordings and collisions',async()=>{
  await assert.rejects(()=>manager.op('archive-recording',{recording:{...record,id:'../bad'}}),{code:'INVALID_RECORDING_ID'});
  await assert.rejects(()=>manager.op('archive-recording',{recording:{...record,stoppedAt:null}}),{code:'INVALID_RECORDING'});
  await assert.rejects(()=>manager.op('archive-recording',{recording:{...record,name:'changed'}}),{code:'RECORDING_EXISTS'});
});
await test('changing paths is staged and does not move existing data',async()=>{
  const newDir=path.join(root,'new-recordings');
  const result=await manager.op('configure',{paths:{recordings:newDir},confirmSensitive:true});
  assert(result.restartRequired);assert.equal(result.effective.recordings,manager.paths.recordings);assert.equal(result.configured.recordings,newDir);
  assert(fs.existsSync(path.join(manager.paths.recordings,'rec-test.recording.json')));assert(!fs.existsSync(newDir));
  assert.equal(new StorageManager().paths.recordings,newDir);
  assert.equal(fs.statSync(path.join(process.env.BROWSERCTRL_HOME,'storage.json')).mode&0o777,0o600);
});
await test('trash requires approval and preserves exact bytes for recovery',async()=>{
  await assert.rejects(()=>manager.op('trash-recording',{recordingId:record.id}),{code:'CONFIRMATION_REQUIRED'});
  const result=await manager.op('trash-recording',{recordingId:record.id,confirmSensitive:true});assert.deepEqual(JSON.parse(fs.readFileSync(result.recoverablePath)),record);
  assert.equal((await manager.op('list-recordings')).recordings.length,0);
});
await test('malformed config fails closed rather than silently using defaults',async()=>{
  fs.writeFileSync(path.join(process.env.BROWSERCTRL_HOME,'storage.json'),'{bad');
  assert.throws(storagePaths,{code:'STORAGE_CONFIG_INVALID'});
});
console.log(`PASS ${count} storage tests; isolated fixtures only`);
