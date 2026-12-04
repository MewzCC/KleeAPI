import {readFile,writeFile,mkdir,mkdtemp,copyFile,rm} from 'node:fs/promises';
import {existsSync,constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve,sep,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {stageRelease} from './build-release.mjs';
import {root} from '../klee-api/app/config.mjs';

// Windows 自带 bsdtar；不使用 PATH 中可能缺少配套 DLL 的 Git/MSYS 版本。
export const tarCommand=process.platform==='win32'?join(process.env.SystemRoot,'System32','tar.exe'):'tar';

function run(command,args,options={}){
  const result=spawnSync(command,args,{cwd:root,encoding:'utf8',windowsHide:true,...options});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Linux 发布步骤失败：'+basename(command)+' (exit '+result.status+', signal '+result.signal+')\n'+(result.stderr||result.stdout||'无命令输出'));
}

/** Linux 包使用目标机 Node，只从现有应用白名单取文件。 */
export async function createLinuxArchive({source=root,output=join(source,'output/releases'),arch='x64'}={}){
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
    const manifest=await stageRelease({source,destination:join(staging,name),platform:'linux',arch});
    const temporary=join(staging,name+'.tar.gz');
    // Git for Windows 的 GNU tar 会把 C: 解释为远程主机；归档路径使用相对名称。
    run(tarCommand,['-czf',basename(temporary),name],{cwd:staging});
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
  const args=process.argv.slice(2);
  if(args.length>1||args.some(arg=>!/^--arch=(x64|arm64)$/.test(arg)))throw Error('用法：npm run release:linux [-- --arch=x64|arm64]');
  const npmCLI=process.env.npm_execpath;
  if(!npmCLI||!existsSync(npmCLI))throw Error('请通过 npm run release:linux 执行打包');
  const arch=args[0]?.split('=')[1]??'x64';
  console.log('[1/3] 安装构建依赖并重新构建前端');
  run(process.execPath,[npmCLI,'--prefix','frontend','ci','--include=dev']);
  run(process.execPath,[npmCLI,'run','build']);
  console.log('[2/3] 组装干净 Linux 应用文件并生成归档');
  const result=await createLinuxArchive({arch});
  console.log('[3/3] 发布包：'+result.archive);
  console.log('SHA-256：'+result.checksum);
  console.log('请在匹配架构的 Linux 上运行 npm run release:verify:linux -- '+result.archive);
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
