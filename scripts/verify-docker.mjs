import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,copyFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {request} from 'node:http';
import {spawnSync} from 'node:child_process';
import {root} from '../klee-api/app/config.mjs';

const args=process.argv.slice(2);
assert.ok(args.length===0||args.length===1&&args[0]==='--no-build','usage: npm run docker:verify [-- --no-build]');
let childEnv={...process.env};
let activeContext;
function run(args,{inherit=false,allowMissingImage=false}={}){
  const command=activeContext?['--context',activeContext,...args]:args;
  const result=spawnSync('docker',command,{cwd:root,env:childEnv,encoding:'utf8',stdio:inherit?'inherit':'pipe',timeout:inherit?1200000:60000,maxBuffer:4*1024*1024,windowsHide:true});
  if(allowMissingImage&&result.status!==0&&result.stderr?.includes('No such image: '+args.at(-1)))return '';
  assert.equal(result.status,0,result.stderr||result.error?.message||'Docker command failed');return result.stdout;
}
const context=JSON.parse(run(['context','inspect']))[0];
assert.match(context.Endpoints.docker.Host,/^(npipe|unix):\/\//,'verification uses only a local Docker engine');
activeContext=context.Name;
assert.equal(run(['info','--format','{{.OSType}}']).trim(),'linux','Docker Desktop must use its Linux engine');
await mkdir(join(root,'output'),{recursive:true});
const temporary=await mkdtemp(join(root,'output/docker-check-'));
const project='klee-check-'+process.pid+'-'+randomBytes(4).toString('hex'),file=join(temporary,'compose.env');
const buildsImage=!args.includes('--no-build');
const image=buildsImage?'klee-api-check:'+project:JSON.parse(run(['compose','-f',join(root,'compose.yaml'),'config','--format','json'])).services.app.image;
if(!buildsImage)run(['image','inspect',image]);
const probes=[],ports={};
try{
  for(const name of ['gateway','workbuddy','trae','qoder']){
    const probe=createServer();probes.push(probe);await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));ports[name]=probe.address().port;
  }
}finally{await Promise.all(probes.map(probe=>new Promise(resolve=>probe.close(resolve))));}
const testSettings={KLEE_IMAGE:image,...Object.fromEntries(Object.entries(ports).map(([name,port])=>['KLEE_'+name.toUpperCase()+'_PORT',String(port)]))};
childEnv={...childEnv,...testSettings,DOCKER_CONTEXT:context.Name};
delete childEnv.BUILDX_BUILDER;
await writeFile(file,Object.entries(testSettings).map(([name,value])=>name+'='+value).join('\n')+'\n');
const compose=['compose','-p',project,'--env-file',file,'-f',join(root,'compose.yaml')];
const control=(...args)=>run([...compose,...args]);
const exec=(...args)=>control('exec','-T','app',...args);
const base=platform=>'http://127.0.0.1:'+ports[platform];
async function ready(){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
    try{
      const cid=control('ps','-q','app').trim();
      if(cid){const state=JSON.parse(run(['inspect',cid]))[0];if(state.State.Health?.Status==='healthy')return state;}
    }catch{}
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  console.error(control('logs','--no-color','--tail','60','app'));throw Error('Docker health check timed out');
}
try{
  if(buildsImage)run(['build','--builder',context.Name,'-t',image,'.'],{inherit:true});
  run([...compose,'up','-d','--pull','never','--no-build'],{inherit:true});
  const initial=await ready();assert.equal(initial.Config.User,'node');assert.equal(initial.HostConfig.ReadonlyRootfs,true);assert.equal(initial.HostConfig.Init,true);
  for(const bindings of Object.values(initial.HostConfig.PortBindings))for(const binding of bindings)assert.equal(binding.HostIp,'127.0.0.1');
  assert.equal(exec('node','-p','process.getuid()').trim(),'1000');
  const [networkName,network]=Object.entries(initial.NetworkSettings.Networks)[0];
  run(['run','--rm','--pull','never','--network',networkName,'--read-only','--cap-drop','ALL','--entrypoint','node',image,'-e',
    `const net=require('node:net');const socket=net.createConnection({host:${JSON.stringify(network.IPAddress)},port:${ports.gateway}});socket.once('connect',()=>{socket.destroy();process.exitCode=1;});socket.once('error',()=>{});socket.setTimeout(2000,()=>socket.destroy());`]);
  const keys={};
  for(const platform of Object.keys(ports)){
    const page=await fetch(base(platform)+'/admin');assert.equal(page.status,200);await page.body?.cancel();
    const privatePath=platform==='gateway'?'/api/gateway/usage':'/api/accounts';
    const anonymous=await fetch(base(platform)+privatePath);assert.equal(anonymous.status,401);await anonymous.body?.cancel();
    const response=await fetch(base(platform)+'/api/key/local',{method:'POST',headers:{Origin:base(platform),'Sec-Fetch-Site':'same-origin','Content-Type':'application/json'},body:'{}'});
    assert.equal(response.status,200);keys[platform]=(await response.json()).apiKey;assert.ok(/^klee-/.test(keys[platform]));
    const authorized=await fetch(base(platform)+privatePath,{headers:{Authorization:'Bearer '+keys[platform]}});assert.equal(authorized.status,200);
    const data=await authorized.json();assert.deepEqual(platform==='gateway'?data.records:data.accounts,[]);
  }
  const foreign=await fetch(base('gateway')+'/api/key/local',{method:'POST',headers:{Origin:'https://foreign.invalid','Sec-Fetch-Site':'same-origin','Content-Type':'application/json'},body:'{}'});
  assert.equal(foreign.status,403);await foreign.body?.cancel();
  const badHost=await new Promise((resolve,reject)=>{
    const req=request(base('gateway')+'/health',{headers:{Host:'foreign.invalid'},timeout:3000},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
    req.on('error',reject);req.on('timeout',()=>req.destroy(Error('Host check timed out')));req.end();
  });assert.equal(badHost,400);
  const models=await fetch(base('gateway')+'/v1/models',{headers:{Authorization:'Bearer '+keys.gateway}});assert.equal(models.status,200);await models.body?.cancel();
  const imageRoot='/opt/klee-api/Gateway-Chat/data/Gateway/codex/output/11111111-1111-4111-8111-111111111111';
  exec('node','--input-type=module','-e',`import fs from 'node:fs';const dir=${JSON.stringify(imageRoot)};fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(dir+'/old.png','expired');fs.writeFileSync(dir+'/new.png','keep');const old=new Date(Date.now()-15*86400000);fs.utimesSync(dir+'/old.png',old,old);`);
  control('up','-d','--pull','never','--no-build','--force-recreate');await ready();
  const persisted=await fetch(base('gateway')+'/api/gateway/usage',{headers:{Authorization:'Bearer '+keys.gateway}});assert.equal(persisted.status,200);await persisted.body?.cancel();
  exec('node','--input-type=module','-e',`import assert from 'node:assert/strict';import fs from 'node:fs';const dir=${JSON.stringify(imageRoot)};assert.equal(fs.existsSync(dir+'/old.png'),false);assert.equal(fs.readFileSync(dir+'/new.png','utf8'),'keep');`);
  console.log('Verified four container services, UI, fresh stores, authentication, Origin/Host checks, non-root/read-only operation, persistent keys and 14-day image cleanup.');
  console.log(exec('codex','--version').trim());
  console.log(exec('node','--input-type=module','-e',await readFile(join(root,'tests/fixtures/container-runtime.mjs'),'utf8')).trim());
  const protocol=join(temporary,'protocol');await mkdir(join(protocol,'fixtures'),{recursive:true});
  for(const name of ['codex-protocol.test.mjs','fixtures/codex-upstream.mjs','fixtures/codex-provider.mjs'])await copyFile(join(root,'tests',name),join(protocol,name));
  run(['run','--rm','--pull','never','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--tmpfs','/tmp:mode=1777,size=512m',
    '--mount',`type=bind,source=${protocol},target=/opt/klee-api/tests,readonly`,'-e','KLEE_CODEX_PROTOCOL_TEST=1','-e','HOME=/tmp',
    '--entrypoint','node',image,'--test','/opt/klee-api/tests/codex-protocol.test.mjs'],{inherit:true});
  const cid=control('ps','-q','app').trim();control('stop','app');
  const stopped=JSON.parse(run(['inspect',cid]))[0];assert.equal(stopped.State.ExitCode,0,'graceful container shutdown');
  console.log('Verified graceful container shutdown.');
}finally{
  assert.match(project,/^klee-check-\d+-[a-f0-9]{8}$/);
  try{control('down','--volumes','--remove-orphans');}
  finally{if(buildsImage){assert.equal(image,'klee-api-check:'+project);run(['image','rm',image],{allowMissingImage:true});}}
}
