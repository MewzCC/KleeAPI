import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,mkdtemp,readdir,rm,open,symlink,readlink,stat} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve,basename} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {root} from '../klee-api/app/config.mjs';
import {verifyLinuxDeployment,verifyNginx} from './verify-linux-deployment.mjs';

if(process.platform!=='linux')throw Error('Linux 冒烟验证必须在真实 Linux 上运行');
const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
const args=process.argv.slice(2),systemd=args.includes('--systemd'),nginx=args.includes('--nginx'),archives=args.filter(arg=>!['--systemd','--nginx'].includes(arg));
assert.ok(archives.length<=1,'usage: release:verify:linux [archive] [--systemd|--nginx]');
const archive=resolve(archives[0]??join(root,'output/releases',`KleeAPI-${pkg.version}-linux-${process.arch}.tar.gz`));
const expected=(await readFile(archive+'.sha256','utf8')).trim().split(/\s+/)[0];
assert.match(expected,/^[a-f0-9]{64}$/);
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'),expected,'archive checksum');

function tar(args){
  const result=spawnSync('tar',args,{encoding:'utf8',env:{...process.env,LC_ALL:'C.UTF-8'},maxBuffer:4*1024*1024});
  assert.equal(result.status,0,result.stderr);return result.stdout;
}
const names=tar(['-tzf',archive]).trim().split('\n');
for(const name of names)assert.ok(!name.startsWith('/')&&!name.includes('\\')&&!name.split('/').includes('..'),'unsafe archive entry');
const types=tar(['-tvzf',archive]).trim().split('\n');
assert.ok(types.every(line=>['-','d'].includes(line[0])),'archive must contain only regular files and directories');

const temporary=await mkdtemp(join(tmpdir(),'klee linux smoke '));
let app,foreground;
const home=join(temporary,'service-home');await mkdir(home);
const path=join(temporary,'no-system-node');await mkdir(path);
const dirnameTool=spawnSync('which',['dirname'],{encoding:'utf8'});assert.equal(dirnameTool.status,0);
await symlink(dirnameTool.stdout.trim(),join(path,'dirname'));
const env={...process.env,HOME:home,PATH:path};delete env.KLEE_NODE;
assert.equal(spawnSync('/bin/bash',['-c','command -v node || command -v npm'],{env}).status,1,'system Node/npm must be absent from PATH');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const health=port=>fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(2000)});
function shell(file,args=[]){
  const result=spawnSync('/bin/bash',[join(app,file),...args],{cwd:app,env,encoding:'utf8',timeout:60000});
  assert.equal(result.status,0,result.stdout+result.stderr);return result.stdout;
}
async function state(){try{return JSON.parse(await readFile(join(app,'runtime/manager.json'),'utf8'));}catch{return null;}}
async function ready(){
  const deadline=Date.now()+40000;
  while(Date.now()<deadline){if((await state())?.status==='ready')return;await wait(100);}
  throw Error('manager did not become ready');
}
let ports={};
async function stopped(){
  const deadline=Date.now()+10000;
  while(await state()){if(Date.now()>deadline)throw Error('manager did not stop');await wait(100);}
  for(const port of Object.values(ports))await assert.rejects(health(port));
}
try{
  tar(['-xzf',archive,'-C',temporary]);
  const folders=(await readdir(temporary,{withFileTypes:true})).filter(d=>d.isDirectory()&&!['service-home','no-system-node'].includes(d.name));
  assert.equal(folders.length,1);app=join(temporary,folders[0].name);
  const manifest=JSON.parse(await readFile(join(app,'release.json'),'utf8'));
  assert.equal(manifest.platform,'linux');assert.equal(manifest.arch,process.arch);
  const bundled=join(app,'runtime/node');
  assert.equal((await stat(bundled)).mode&0o777,0o755,'bundled Node must preserve executable permissions');
  assert.equal(createHash('sha256').update(await readFile(bundled)).digest('hex'),manifest.files['runtime/node']);
  const version=spawnSync(bundled,['-p','process.versions.node'],{env,encoding:'utf8'});
  assert.equal(version.status,0,version.stderr);assert.equal(version.stdout.trim(),manifest.nodeVersion);
  for(const name of Object.keys(manifest.files))assert.doesNotMatch(name,/(?:^|\/)(?:data|credentials|auths|pets)(?:\/|$)|(?:^|\/)(?:manager\.json|api-key\.txt)|\.(exe|dll|log)$/i);
  const probes=[];
  try{
    for(const name of ['workbuddy','trae','qoder','gateway']){
      const probe=createServer();probes.push(probe);probe.listen(0,'127.0.0.1');await once(probe,'listening');ports[name]=probe.address().port;
    }
    await writeFile(join(app,'klee-config.json'),JSON.stringify(Object.fromEntries(Object.entries(ports).map(([name,port])=>[name,{port}]))));
  }finally{await Promise.all(probes.map(probe=>new Promise(resolve=>probe.close(resolve))));}
  shell('Start-Manager.sh');await ready();
  const first=(await state()).pid;shell('Start-Manager.sh');assert.equal((await state()).pid,first,'repeated startup must reuse manager');
  for(const pid of [first,...(await state()).children.map(child=>child.pid)])assert.equal(await readlink(`/proc/${pid}/exe`),bundled,'manager and all services must use bundled Node');
  assert.match(shell('Status-Manager.sh'),/"status": "ready"/);
  for(const [platform,port]of Object.entries(ports)){
    assert.equal((await(await health(port)).json()).platform,platform);
    const name={workbuddy:'WorkBuddy',trae:'Trae',qoder:'Qoder',gateway:'Gateway'}[platform];
    const key=(await readFile(join(app,`${name}-Chat/data/${name}/api-key.txt`),'utf8')).trim();
    const path=platform==='gateway'?'/api/gateway/usage':'/api/accounts';
    const anonymous=await fetch(`http://127.0.0.1:${port}${path}`);assert.equal(anonymous.status,401);await anonymous.body?.cancel();
    const data=await(await fetch(`http://127.0.0.1:${port}${path}`,{headers:{Authorization:'Bearer '+key}})).json();
    assert.deepEqual(platform==='gateway'?data.records:data.accounts,[]);
  }
  const page=await fetch(`http://127.0.0.1:${ports.gateway}/admin`);assert.equal(page.status,200);await page.body?.cancel();
  shell('Stop-Manager.sh');await stopped();
  // Recovery must not rely on a stale PID being unused after the next boot.
  await writeFile(join(app,'runtime/manager.json'),JSON.stringify({root:app,pid:process.pid,port:ports.gateway,token:'a'.repeat(64),instance:'b'.repeat(32)}));
  shell('Start-Manager.sh');await ready();shell('Stop-Manager.sh');await stopped();
  await writeFile(join(app,'runtime/manager.json'),'{"root":');
  const log=await open(join(temporary,'foreground.log'),'w');
  try{foreground=spawn('/bin/bash',[join(app,'Start-Manager.sh'),'--foreground'],{cwd:app,env,stdio:['ignore',log.fd,log.fd]});}finally{await log.close();}
  await ready();
  const exit=once(foreground,'exit');foreground.kill('SIGTERM');
  const [code,signal]=await Promise.race([exit,wait(15000).then(()=>{throw Error('SIGTERM timeout');})]);
  assert.ok(code===0||signal==='SIGTERM');await stopped();foreground=null;
  shell('Start-Manager.sh');await ready();shell('Stop-Manager.sh');await stopped();
  if(systemd)await verifyLinuxDeployment({app,home,ports});
  else if(nginx){
    shell('Start-Manager.sh');await ready();
    try{await verifyNginx({app,home,gatewayPort:ports.gateway});}
    finally{shell('Stop-Manager.sh');await stopped();}
  }
  console.log('Linux portable archive verified without system Node/npm: bundled runtime, four services, empty stores, authentication, headless startup, status, SIGTERM and restart.');
  console.log(basename(archive));
}finally{
  if(foreground&&foreground.exitCode===null)foreground.kill('SIGTERM');
  if(app&&await state())try{shell('Stop-Manager.sh');}catch{}
  await rm(temporary,{recursive:true,force:true});
}
