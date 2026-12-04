import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,copyFile,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import * as manager from '../scripts/manager.mjs';
import {AccountStore} from '../klee-api/app/store.mjs';

test('Linux installation identity retains path case while Windows identity remains compatible',()=>{
  assert.notEqual(manager.installationIdentity('/opt/KleeAPI','linux'),manager.installationIdentity('/opt/kleeapi','linux'));
  assert.equal(manager.installationIdentity('/opt/KleeAPI','win32'),resolve('/opt/KleeAPI').toLowerCase());
});

const shell=process.platform==='linux'?'/bin/bash':process.platform==='win32'&&existsSync('C:/Program Files/Git/bin/bash.exe')?'C:/Program Files/Git/bin/bash.exe':null;
const shellPath=path=>process.platform==='win32'?path.replace(/\\/g,'/').replace(/^([A-Za-z]):/,(_,drive)=>'/'+drive.toLowerCase()):path;
test('Linux shell launchers handle spaces, explicit Node, foreground/status and exit codes', {skip:!shell},async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee linux source '));
  t.after(()=>rm(base,{recursive:true,force:true}));
  await mkdir(join(base,'scripts'));
  for(const file of ['Start-Manager.sh','Stop-Manager.sh','Status-Manager.sh','scripts/resolve-node.sh']){
    await copyFile(new URL('../'+file,import.meta.url),join(base,file));
  }
  await writeFile(join(base,'scripts/manager.mjs'),'console.log(JSON.stringify(process.argv.slice(2)));process.exit(Number(process.env.TEST_EXIT||0));');
  const env={...process.env,KLEE_NODE:shellPath(process.execPath)};
  for(const [file,args,expected]of [
    ['Start-Manager.sh',[],['start','--detach','--no-browser']],
    ['Start-Manager.sh',['--foreground'],['start','--no-browser']],
    ['Stop-Manager.sh',[],['stop']],['Status-Manager.sh',[],['status']],
  ]){
    const result=spawnSync(shell,[shellPath(join(base,file)),...args],{cwd:base,env,encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout.trim()),expected);
  }
  const result=spawnSync(shell,[shellPath(join(base,'Start-Manager.sh'))],{env:{...env,TEST_EXIT:'7'},encoding:'utf8'});
  assert.equal(result.status,7);
  const missing=spawnSync(shell,[shellPath(join(base,'Start-Manager.sh'))],{env:{...env,KLEE_NODE:shellPath(join(base,'missing node'))},encoding:'utf8'});
  assert.notEqual(missing.status,0);assert.match(missing.stderr,/KLEE_NODE/);
  const old=join(base,'old node');
  await writeFile(old,'#!/bin/sh\nexit 1\n');await chmod(old,0o755);
  const unsupported=spawnSync(shell,[shellPath(join(base,'Start-Manager.sh'))],{env:{...env,KLEE_NODE:shellPath(old)},encoding:'utf8'});
  assert.notEqual(unsupported.status,0);assert.match(unsupported.stderr,/22\.12/);
});

test('fresh Linux accounts use restricted local AES storage without invoking Windows protection', {skip:process.platform!=='linux'},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'klee-linux-store-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=await new AccountStore({platform:'fixture',dir,normalize:x=>x}).init();
  assert.equal(store.protectKey,false);
  assert.equal(JSON.parse(await readFile(store.keyFile,'utf8')).dpapi,false);
  const saved=JSON.parse(await readFile(store.keyFile,'utf8'));saved.dpapi=true;
  await writeFile(store.keyFile,JSON.stringify(saved));
  await assert.rejects(new AccountStore({platform:'fixture',dir,normalize:x=>x}).init(),/Windows.*重新登录/);
  assert.deepEqual(JSON.parse(await readFile(store.keyFile,'utf8')),saved,'foreign credentials must not be overwritten');
});
