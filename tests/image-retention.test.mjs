import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,utimes,lstat,readFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';

const day=86400000,task='11111111-1111-4111-8111-111111111111',uid='22222222-2222-4222-8222-222222222222';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function exists(file){try{await lstat(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function untilRemoved(file){const end=Date.now()+2000;while(await exists(file)){assert.ok(Date.now()<end,'expired image must be removed: '+file);await wait(20);}}
async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'klee image retention ')),home=join(base,'Gateway-Chat/data/Gateway/codex');
  t.after(()=>rm(base,{recursive:true,force:true}));
  async function put(relative,age,contents='fixture'){
    const file=join(home,relative);await mkdir(dirname(file),{recursive:true});await writeFile(file,contents);
    const date=new Date(Date.now()-age);await utimes(file,date,date);return file;
  }
  const start=()=>{const pool=createCodexPool({base});t.after(()=>pool.close());return pool;};
  return {base,home,put,start};
}

test('startup expires 14-day generated images but preserves fresh images, auth and unknown files',async t=>{
  const f=await fixture(t),old=await f.put(`output/${task}/image.png`,14*day);
  const fresh=await f.put(`output/${task}/new.webp`,14*day-60000),auth=await f.put('auth.json',30*day,'private-auth');
  const unknown=await f.put(`output/${task}/notes.txt`,30*day,'keep');
  f.start();await untilRemoved(old);
  assert.equal(await exists(fresh),true);assert.equal(await readFile(auth,'utf8'),'private-auth');assert.equal(await readFile(unknown,'utf8'),'keep');
});

test('cleanup covers legacy and isolated account CLI attachments without deleting account settings',async t=>{
  const f=await fixture(t),legacy=await f.put('generated_images/old.png',15*day);
  const account=await f.put(`accounts/${uid}/generated_images/old.jpg`,15*day);
  const fresh=await f.put(`accounts/${uid}/generated_images/new.png`,day);
  const auth=await f.put(`accounts/${uid}/auth.json`,30*day);
  f.start();await untilRemoved(legacy);await untilRemoved(account);
  assert.equal(await exists(fresh),true);assert.equal(await exists(auth),true);
});

test('expired empty task directories are removed while new in-progress tasks remain',async t=>{
  const f=await fixture(t),old=join(f.home,'output',task),fresh=join(f.home,'output','33333333-3333-4333-8333-333333333333');
  await mkdir(old,{recursive:true});await mkdir(fresh,{recursive:true});
  const date=new Date(Date.now()-15*day);await utimes(old,date,date);
  f.start();await untilRemoved(old);assert.equal(await exists(fresh),true);
});

test('image cleanup never follows directory links outside the generated store',async t=>{
  const f=await fixture(t),outside=join(f.base,'outside'),linked=join(f.home,'output',task);
  await mkdir(outside);await mkdir(dirname(linked),{recursive:true});
  const image=join(outside,'image.png');await writeFile(image,'outside');const date=new Date(Date.now()-30*day);await utimes(image,date,date);
  await symlink(outside,linked,process.platform==='win32'?'junction':'dir');
  const marker=await f.put('generated_images/expired.png',15*day);
  f.start();await untilRemoved(marker);assert.equal(await readFile(image,'utf8'),'outside');assert.equal((await lstat(linked)).isSymbolicLink(),true);
});

test('cleanup does not traverse a linked output root',async t=>{
  const f=await fixture(t),outside=join(f.base,'outside');await mkdir(outside);await mkdir(f.home,{recursive:true});
  const image=join(outside,'image.png');await writeFile(image,'outside');const date=new Date(Date.now()-30*day);await utimes(image,date,date);
  await symlink(outside,join(f.home,'output'),process.platform==='win32'?'junction':'dir');
  const marker=await f.put('generated_images/expired.png',15*day);
  f.start();await untilRemoved(marker);assert.equal(await readFile(image,'utf8'),'outside');
});

test('daily cleanup runs while the service stays up and stops with the pool',async t=>{
  const f=await fixture(t),initial=await f.put('generated_images/initial.png',15*day);
  t.mock.timers.enable({apis:['setInterval']});
  const pool=f.start();await untilRemoved(initial);
  const later=await f.put('generated_images/later.png',15*day);
  t.mock.timers.tick(day);await untilRemoved(later);
  await pool.close();
  const afterClose=await f.put('generated_images/after-close.png',15*day);
  t.mock.timers.tick(day);await wait(30);assert.equal(await exists(afterClose),true);
});

test('a directory replaced by a link during the scan cannot redirect deletion outside storage',async t=>{
  const f=await fixture(t),target=await f.put(`output/${task}/image.png`,15*day);
  const outside=join(f.base,'outside');await mkdir(outside);await writeFile(join(outside,'image.png'),'outside');
  const marker=await f.put('generated_images/expired.png',15*day),original=fs.promises.lstat;
  let swapped=false;
  const mock=t.mock.method(fs.promises,'lstat',async(file,...args)=>{
    const entry=await original(file,...args);
    if(file===target&&!swapped){
      swapped=true;fs.renameSync(dirname(target),dirname(target)+'-preserved');
      fs.symlinkSync(outside,dirname(target),process.platform==='win32'?'junction':'dir');
    }
    return entry;
  });
  syncBuiltinESMExports();
  try{
    const pool=f.start();await untilRemoved(marker);await pool.close();
    assert.equal(swapped,true);assert.equal(await exists(join(outside,'image.png')),true,'outside image must not be deleted');
    assert.equal(await readFile(join(outside,'image.png'),'utf8'),'outside');
  }finally{mock.mock.restore();syncBuiltinESMExports();}
});

test('one locked image does not prevent other task and account images from expiring',async t=>{
  const f=await fixture(t),blocked=await f.put(`output/${task}/image.png`,15*day);
  const legacy=await f.put('generated_images/expired.png',15*day),account=await f.put(`accounts/${uid}/generated_images/old.jpg`,15*day);
  const originalAsync=fs.promises.unlink,originalSync=fs.unlinkSync;
  const fail=()=>{throw Object.assign(Error('simulated sharing violation'),{code:'EACCES'});};
  const asyncMock=t.mock.method(fs.promises,'unlink',(file,...args)=>file===blocked?Promise.reject(Object.assign(Error('simulated sharing violation'),{code:'EACCES'})):originalAsync(file,...args));
  const syncMock=t.mock.method(fs,'unlinkSync',(file,...args)=>file===blocked?fail():originalSync(file,...args));
  t.mock.method(console,'error',()=>{});syncBuiltinESMExports();
  try{
    const pool=f.start();await untilRemoved(legacy);await untilRemoved(account);await pool.close();
    assert.equal(await exists(blocked),true);
  }finally{asyncMock.mock.restore();syncMock.mock.restore();syncBuiltinESMExports();}
});
