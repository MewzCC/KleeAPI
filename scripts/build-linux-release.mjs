import {readFile,writeFile,mkdir,mkdtemp,copyFile,rm} from 'node:fs/promises';
import {existsSync,constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve,sep,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {stageRelease,verifyDownload,nodeVersion} from './build-release.mjs';
import {root} from '../klee-api/app/config.mjs';

function run(command,args,options={}){
  const result=spawnSync(command,args,{cwd:root,encoding:'utf8',windowsHide:true,...options});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Linux 发布步骤失败：'+basename(command)+' (exit '+result.status+', signal '+result.signal+')\n'+(result.stderr||result.stdout||'无命令输出'));
}

// 来自固定官方版本的 SHASUMS256.txt；升级时同时更新两种架构的校验值。
const nodeArchives={
  x64:'361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9',
  arm64:'95c264150aceb7f3437a29fd6984924f5f8d1511ea3cbd6c508b83f6c555dae2',
};
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

export function validateLinuxNode(bytes,arch){
  if(bytes.length<64||bytes.subarray(0,4).toString('binary')!=='\x7fELF'||bytes[4]!==2||bytes[5]!==1)throw Error('官方 Node 不是完整的 Linux ELF64 二进制');
  if(!Object.hasOwn(nodeArchives,arch)||bytes.readUInt16LE(18)!=={x64:62,arm64:183}[arch])throw Error('Node 二进制架构与 Linux 发布包不匹配');
}

async function downloadLinuxRuntime(arch){
  const expected=nodeArchives[arch];
  if(!expected)throw Error('不支持的 Linux Node 架构');
  const name=`node-v${nodeVersion}-linux-${arch}`,url=`https://nodejs.org/dist/v${nodeVersion}/${name}.tar.gz`;
  const cache=join(root,'output/release-cache');await mkdir(cache,{recursive:true});
  const file=join(cache,expected);
  if(existsSync(file))verifyDownload(await readFile(file),'sha256',expected);
  else{
    const response=await fetch(url,{signal:AbortSignal.timeout(180000),redirect:'error'});
    if(!response.ok)throw Error('官方 Linux Node 下载失败：HTTP '+response.status);
    const bytes=verifyDownload(Buffer.from(await response.arrayBuffer()),'sha256',expected);
    await writeFile(file,bytes,{flag:'wx'});
  }
  function entry(path){
    const result=spawnSync('tar',['-xOzf',file,name+'/'+path],{maxBuffer:256*1024*1024});
    if(result.error)throw result.error;
    if(result.status!==0||!result.stdout?.length)throw Error('官方 Node 归档无法读取：'+path);
    return result.stdout;
  }
  const node=entry('bin/node'),license=entry('LICENSE');validateLinuxNode(node,arch);
  return {node,'Node-LICENSE.txt':license,'Node-SOURCE.json':Buffer.from(JSON.stringify({version:nodeVersion,platform:'linux',arch,url,sha256:expected,binarySHA256:sha256(node),licenseSHA256:sha256(license)},null,2)+'\n')};
}

/** 仅组装应用白名单与已校验的官方 Node，不读取发布机器的运行数据。 */
export async function createLinuxArchive({source=root,output=join(source,'output/releases'),arch='x64',runtimeFiles}={}){
  if(process.platform!=='linux')throw Error('Linux 归档需要在 Linux 构建机执行，以保留 POSIX 文件权限；Windows 请使用 release:win。');
  if(!['x64','arm64'].includes(arch))throw Error('Linux 发布架构仅支持 x64 或 arm64');
  const pkg=JSON.parse(await readFile(join(source,'package.json'),'utf8'));
  if(!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pkg.version))throw Error('package.json 版本号无效');
  const name=`KleeAPI-${pkg.version}-linux-${arch}`;
  output=resolve(output);
  const archive=join(output,name+'.tar.gz');
  if(existsSync(archive)||existsSync(archive+'.sha256'))throw Error('此版本的 Linux 发布包已存在，拒绝覆盖');
  await mkdir(output,{recursive:true});
  const staging=await mkdtemp(join(output,'.linux-staging-'));
  try{
    const runtime=runtimeFiles??await downloadLinuxRuntime(arch);
    if(!runtime.node?.length)throw Error('Linux 便携包缺少内置 Node 运行时');
    const manifest=await stageRelease({source,destination:join(staging,name),platform:'linux',arch,runtimeFiles:runtime});
    const temporary=join(staging,name+'.tar.gz');
    run('tar',['-czf',basename(temporary),name],{cwd:staging});
    const checksum=createHash('sha256').update(await readFile(temporary)).digest('hex');
    await copyFile(temporary,archive,constants.COPYFILE_EXCL);
    await writeFile(archive+'.sha256',checksum+'  '+basename(archive)+'\n',{flag:'wx'});
    return {archive,checksum,manifest};
  }finally{
    if(!resolve(staging).startsWith(output+sep+'.linux-staging-'))throw Error('拒绝清理发布目录外的路径');
    await rm(staging,{recursive:true,force:true});
  }
}

async function main(){
  if(process.platform!=='linux')throw Error('请在 Linux 构建机执行 npm run release:linux；Windows 请使用 npm run release:win。');
  const args=process.argv.slice(2);
  if(args.length>1||args.some(arg=>!/^--arch=(x64|arm64)$/.test(arg)))throw Error('用法：npm run release:linux [-- --arch=x64|arm64]');
  const npmCLI=process.env.npm_execpath;
  if(!npmCLI||!existsSync(npmCLI))throw Error('请通过 npm run release:linux 执行打包');
  const arch=args[0]?.split('=')[1]??'x64';
  console.log('[1/3] 安装构建依赖并重新构建前端');
  run(process.execPath,[npmCLI,'--prefix','frontend','ci','--include=dev']);
  run(process.execPath,[npmCLI,'run','build']);
  console.log('[2/3] 下载并校验官方 Linux Node，组装免安装发布包');
  const result=await createLinuxArchive({arch});
  console.log('[3/3] 发布包：'+result.archive);
  console.log('SHA-256：'+result.checksum);
  console.log('请在匹配架构的 Linux 上运行 npm run release:verify:linux -- '+result.archive);
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
