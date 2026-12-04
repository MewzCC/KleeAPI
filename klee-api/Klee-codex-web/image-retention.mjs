import {lstat,readdir} from 'node:fs/promises';
import {lstatSync,realpathSync,unlinkSync,rmdirSync} from 'node:fs';
import {join,relative,isAbsolute,sep} from 'node:path';

const day=86400000,retention=14*day;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const image=/\.(png|jpe?g|webp)$/i;
async function info(path){try{return await lstat(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}}
async function directory(path){const entry=await info(path);return entry?.isDirectory()&&!entry.isSymbolicLink();}

/** 只清理生成目录里的过期图片；链接、未知文件、凭据及近期任务都保留。 */
async function sweep(base){
  const cutoff=Date.now()-retention;
  const trusted=realpathSync(base);
  let home=trusted,failed=false;
  async function safely(action){try{return await action();}catch(error){if(error.code!=='ENOENT')failed=true;}}
  function unchanged(path,saved){
    const local=relative(trusted,path);if(!local||local.startsWith('..')||isAbsolute(local))return null;
    let current=trusted,entry;
    const parts=local.split(sep);
    for(let index=0;index<parts.length;index++){
      current=join(current,parts[index]);entry=lstatSync(current);
      if(entry.isSymbolicLink()||index<parts.length-1&&!entry.isDirectory())return null;
    }
    return entry.dev===saved.dev&&entry.ino===saved.ino?entry:null;
  }
  for(const part of ['Gateway-Chat','data','Gateway','codex']){
    home=join(home,part);if(!await directory(home))return;
  }
  async function prune(path,removeEmpty=false){
    await safely(async()=>{
      const entry=await info(path);if(!entry?.isDirectory()||entry.isSymbolicLink()||!unchanged(path,entry))return;
      for(const name of await readdir(path))await safely(async()=>{
        const file=join(path,name),saved=await info(file);
        if(!saved||saved.isSymbolicLink())return;
        if(saved.isDirectory())await prune(file,true);
        else if(saved.isFile()&&image.test(name)&&saved.mtimeMs<=cutoff){
          // 删除前不再 await：复核全部祖先、文件身份与最新时间，缩小目录替换的窗口。
          const current=unchanged(file,saved);
          if(current?.isFile()&&current.mtimeMs<=cutoff)unlinkSync(file);
        }
      });
      if(removeEmpty&&entry.mtimeMs<=cutoff&&unchanged(path,entry)){
        try{rmdirSync(path);}catch(error){if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code))throw error;}
      }
    });
  }
  const output=join(home,'output');
  await safely(async()=>{if(await directory(output))for(const name of await readdir(output))if(uuid.test(name))await prune(join(output,name),true);});
  await prune(join(home,'generated_images'));
  const accounts=join(home,'accounts');
  await safely(async()=>{
    if(await directory(accounts))for(const name of await readdir(accounts))await safely(async()=>{
      const account=join(accounts,name);
      if(uuid.test(name)&&await directory(account))await prune(join(account,'generated_images'));
    });
  });
  return failed;
}

export function startImageCleanup(base){
  let closed=false,running=null;
  function run(){
    if(closed||running)return;
    const warn=()=>console.error('部分过期生成图片未能清理，请检查本地目录权限与磁盘状态。');
    running=sweep(base).then(failed=>{if(failed)warn();},warn).finally(()=>{running=null;});
  }
  run();
  const timer=setInterval(run,day);timer.unref();
  return {async close(){closed=true;clearInterval(timer);await running;}};
}
