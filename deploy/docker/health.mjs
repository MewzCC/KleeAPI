import {loadConfig} from '../../klee-api/app/config.mjs';
try{
  const {ports}=loadConfig();
  await Promise.all(Object.entries(ports).map(async([platform,port])=>{
    const response=await fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(2000)});
    const result=await response.json();
    if(!response.ok||result.ok!==true||result.name!=='KleeAPI'||result.platform!==platform)throw Error('unhealthy');
  }));
}catch{process.exitCode=1;}
