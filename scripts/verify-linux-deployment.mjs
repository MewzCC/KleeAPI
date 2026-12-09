import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {userInfo} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function run(command,args){
  const result=spawnSync(command,args,{encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr||result.error?.message||command+' failed');
  return result.stdout;
}
async function until(check,message){
  const end=Date.now()+25000;
  while(Date.now()<end){if(await check())return;await wait(100);}
  throw Error(message);
}
const systemdQuote=value=>JSON.stringify(value.replace(/%/g,'%%'));
const nginxQuote=value=>JSON.stringify(value.replace(/\$/g,'\\$'));

/** 专用验证机上使用临时安装与独立 unit，不接触生产服务或真实账号。 */
export async function verifyLinuxDeployment({app,home,ports}){
  assert.equal(process.platform,'linux');await access('/run/systemd/system');
  const name=`klee-api-check-${process.pid}.service`,unitPath='/etc/systemd/system/'+name;
  const localUnit=join(home,name),stateFile=join(app,'runtime/manager.json');
  async function state(){try{return JSON.parse(await readFile(stateFile,'utf8'));}catch{return null;}}
  async function ready(previous){await until(async()=>{const current=await state();return current?.status==='ready'&&current.pid!==previous;},'systemd manager readiness timeout');}
  async function stopped(){
    await until(async()=>!await state(),'systemd manager did not stop');
    for(const port of Object.values(ports))await assert.rejects(fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(1000)}));
  }
  const ctl=(...args)=>run('sudo',['systemctl',...args]);
  const template=await readFile(join(app,'deploy/linux/klee-api.service'),'utf8');
  const unit=template.replace(/^User=.*$/m,'User='+userInfo().username)
    .replace(/^Group=.*$/m,'Group='+process.getgid())
    .replace(/^WorkingDirectory=.*$/m,'WorkingDirectory='+app.replace(/%/g,'%%'))
    .replace(/^Environment=HOME=.*$/m,'Environment='+systemdQuote('HOME='+home))
    .replace(/^Environment=PATH=.*$/m,'Environment='+systemdQuote('PATH='+join(app,'runtime')+':/usr/local/bin:/usr/bin:/bin'))
    .replace(/^ExecStart=.*$/m,'ExecStart='+systemdQuote(join(app,'runtime/node'))+' '+systemdQuote(join(app,'scripts/manager.mjs'))+' start --no-browser');
  await writeFile(localUnit,unit,{mode:0o600});
  run('systemd-analyze',['verify',localUnit]);
  let installed=false;
  try{
    run('sudo',['install','-m','0644',localUnit,unitPath]);
    installed=true;
    ctl('daemon-reload');ctl('start',name);await ready();
    assert.equal(ctl('is-active',name).trim(),'active');
    await verifyNginx({app,home,gatewayPort:ports.gateway});
    ctl('stop',name);await stopped();
    ctl('start',name);await ready();
    const previous=(await state()).pid;
    ctl('kill','--kill-who=main','--signal=SIGKILL',name);
    await ready(previous);
    for(const port of Object.values(ports))assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status,200);
    ctl('stop',name);await stopped();
    console.log('Verified systemd start/stop, main-process crash recovery and child process cleanup.');
  }finally{
    // The path is a literal systemd directory plus this verifier's own PID-based unit name.
    if(installed){
      try{ctl('stop',name);}
      finally{run('sudo',['unlink',unitPath]);ctl('daemon-reload');}
    }
  }
}

export async function verifyNginx({app,home,gatewayPort}){
  const directory=join(home,'nginx');await mkdir(directory);
  const probe=createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const conf=join(directory,'nginx.conf');
  const sample=await readFile(join(app,'deploy/nginx-api.conf'),'utf8');
  await writeFile(conf,`pid ${nginxQuote(join(directory,'nginx.pid'))};
error_log stderr;
events { worker_connections 64; }
http {
  access_log off;
  client_body_temp_path ${nginxQuote(join(directory,'client-body'))};
  proxy_temp_path ${nginxQuote(join(directory,'proxy-temp'))};
  server { listen 127.0.0.1:${port}; server_name localhost;
    ${sample.replaceAll('127.0.0.1:18887','127.0.0.1:'+gatewayPort)}
  }
}
`);
  run('nginx',['-t','-p',directory,'-c',conf]);
  const child=spawn('nginx',['-p',directory,'-c',conf,'-g','daemon off;'],{stdio:['ignore','ignore','pipe']});
  let errors='';child.stderr.on('data',data=>{errors+=data;});
  const base=`http://127.0.0.1:${port}`;
  try{
    await until(async()=>{try{const response=await fetch(base+'/health',{signal:AbortSignal.timeout(500)});await response.body?.cancel();return response.status===404;}catch{return false;}},'Nginx readiness timeout: '+errors);
    for(const prefix of ['','/codex'])for(const path of ['/models','/chat/completions','/responses','/images/generations']){
      const response=await fetch(base+prefix+'/v1'+path,{method:path==='/models'?'GET':'POST',signal:AbortSignal.timeout(3000)});
      assert.equal(response.status,401,'Nginx forwards allowed API route and preserves authentication');await response.body?.cancel();
    }
    for(const path of ['/admin','/api/accounts','/api/key/local','/health','/codex/v1/unknown']){
      const response=await fetch(base+path);assert.equal(response.status,404,path);await response.body?.cancel();
    }
    const key=(await readFile(join(app,'Gateway-Chat/data/Gateway/api-key.txt'),'utf8')).trim();
    const response=await fetch(base+'/v1/models',{headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200,'Nginx forwards the Bearer key and expected loopback Host');await response.body?.cancel();
    console.log('Verified actual Nginx API-only routes, management isolation, Host and Bearer forwarding.');
  }finally{
    if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}
  }
}
