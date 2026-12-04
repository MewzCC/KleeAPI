import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'klee manager recovery ')),children=[];
  for(const file of ['scripts/manager.mjs','scripts/preflight.mjs','klee-api/app/config.mjs','klee-api/app/store.mjs','klee-api/app/http.mjs']){
    await mkdir(join(base,file,'..'),{recursive:true});
    await copyFile(new URL('../'+file,import.meta.url),join(base,file));
  }
  await mkdir(join(base,'runtime'));
  await mkdir(join(base,'frontend/dist'),{recursive:true});
  await writeFile(join(base,'frontend/dist/index.html'),'<html>fixture</html>');
  const ports={},probes=[];
  for(const name of ['workbuddy','trae','qoder','gateway']){
    const probe=createServer();probes.push(probe);
    await new Promise(r=>probe.listen(0,'127.0.0.1',r));ports[name]=probe.address().port;
  }
  await Promise.all(probes.map(probe=>new Promise(r=>probe.close(r))));
  await writeFile(join(base,'klee-config.json'),JSON.stringify(Object.fromEntries(Object.entries(ports).map(([name,port])=>[name,{port}]))));
  const service=`import {createServer} from 'node:http';import {readFileSync} from 'node:fs';const name=process.argv.includes('--provider')?process.argv.at(-1):'gateway';const config=JSON.parse(readFileSync('klee-config.json'));createServer((req,res)=>res.end(JSON.stringify({ok:true,name:'KleeAPI',platform:name}))).listen(config[name].port,'127.0.0.1');`;
  for(const file of ['server.mjs','gateway.mjs'])await writeFile(join(base,'klee-api/app',file),service);
  const stateFile=join(base,'runtime/manager.json');
  const command=(...args)=>spawnSync(process.execPath,[join(base,'scripts/manager.mjs'),...args],{cwd:base,encoding:'utf8',timeout:15000,windowsHide:true});
  function start(args=['start','--no-browser']){
    const child=spawn(process.execPath,[join(base,'scripts/manager.mjs'),...args],{cwd:base,windowsHide:true,stdio:['ignore','pipe','pipe']});
    child.output='';for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{child.output+=data;});children.push(child);return child;
  }
  async function ready(child){
    const deadline=Date.now()+12000;
    while(Date.now()<deadline){
      assert.equal(child.exitCode,null,child.output);
      try{const state=JSON.parse(await readFile(stateFile,'utf8'));if(state.status==='ready'&&state.pid===child.pid)return state;}catch{}
      await wait(30);
    }
    throw Error('manager readiness timeout: '+child.output);
  }
  t.after(async()=>{
    command('stop');
    for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await Promise.all(children.map(child=>child.exitCode!==null||child.signalCode!==null?null:once(child,'exit')));
    await rm(base,{recursive:true,force:true});
  });
  return {base,stateFile,ports,command,start,ready};
}

test('manager recovers stale state even when its saved PID belongs to a live unrelated process',async t=>{
  const f=await fixture(t);
  await writeFile(f.stateFile,JSON.stringify({root:process.platform==='win32'?resolve(f.base).toLowerCase():resolve(f.base),pid:process.pid,port:f.ports.gateway,token:'a'.repeat(64),instance:'b'.repeat(32)}));
  await f.ready(f.start());
  assert.equal(f.command('status').status,0);
  assert.equal(f.command('stop').status,0);
  assert.doesNotThrow(()=>process.kill(process.pid,0),'unrelated process is never stopped');
});

test('manager recovers truncated JSON left by an interrupted state write',async t=>{
  const f=await fixture(t);await writeFile(f.stateFile,'{"root":');
  await f.ready(f.start());assert.equal(f.command('stop').status,0);
});

test('a live manager keeps exclusive ownership when its state file is damaged or missing',async t=>{
  const f=await fixture(t),first=f.start(),state=await f.ready(first);
  for(const contents of ['{"root":','']){
    await writeFile(f.stateFile,contents);
    const second=f.command('start','--no-browser');
    assert.notEqual(second.status,0,'second manager must be refused');
    assert.equal(first.exitCode,null);
  }
  await writeFile(f.stateFile,JSON.stringify(state));
  assert.equal(f.command('stop').status,0);
});

test('manager startup is exclusive and its OS lock is released after forced termination',async t=>{
  const f=await fixture(t),first=f.start(),state=await f.ready(first);
  assert.notEqual(f.command('start','--no-browser').status,0);
  const exited=once(first,'exit');first.kill('SIGKILL');await exited;
  // Only the fixture's own service processes are stopped; the manager never uses saved PIDs for this.
  for(const child of state.children)try{process.kill(child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
  await wait(100);
  await f.ready(f.start());assert.equal(f.command('stop').status,0);
});

test('Windows startup retries an atomic state replacement while a reader temporarily denies delete sharing',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t);await writeFile(f.stateFile,'{}');
  const holder=spawn(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',"$file=[IO.File]::Open($env:KLEE_TEST_STATE,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite); [Console]::WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 2000; $file.Dispose()"],{env:{...process.env,KLEE_TEST_STATE:f.stateFile},windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(holder.exitCode===null&&holder.signalCode===null)holder.kill();});
  await once(holder.stdout,'data');
  await f.ready(f.start());assert.equal(f.command('stop').status,0);
});

test('simultaneous detached starts prepare the source installation only under exclusive ownership',async t=>{
  const f=await fixture(t),marker=join(f.base,'preparations.txt');
  await writeFile(join(f.base,'scripts/preflight.mjs'),`import {appendFileSync} from 'node:fs';export async function prepareInstallation(){appendFileSync(${JSON.stringify(marker)},'prepare\\n');await new Promise(r=>setTimeout(r,250));}`);
  const children=[f.start(['start','--detach','--no-browser']),f.start(['start','--detach','--no-browser'])];
  const results=await Promise.all(children.map(child=>once(child,'exit')));
  assert.ok(results.some(([code])=>code===0),children.map(child=>child.output).join('\n'));
  assert.equal((await readFile(marker,'utf8')).trim().split('\n').length,1,'only the owning manager prepares/builds the installation');
  assert.equal(f.command('status').status,0);assert.equal(f.command('stop').status,0);
});
