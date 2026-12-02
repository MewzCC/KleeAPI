async (page) => {
  const origin=new URL(page.url()).origin;
  const assert=(value,message)=>{if(!value)throw Error(message)};
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let connected=true,mode='success',calls=0,release,body;
  await page.context().addInitScript(()=>{
    if(!['127.0.0.1','localhost'].includes(location.hostname))return;
    sessionStorage.setItem('klee.gateway','klee-image-fixture');localStorage.setItem('klee.theme','default');
  });
  const png=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=64;canvas.height=48;
    const context=canvas.getContext('2d');context.fillStyle='#a6decb';context.fillRect(0,0,64,48);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.context().route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(!['127.0.0.1','localhost'].includes(url.hostname))return route.abort();
    if(!url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/v1/'))return route.continue();
    if(url.pathname==='/api/config')return route.fulfill({json:{platform:'gateway',ports:{gateway:18887,workbuddy:18791,trae:17864,qoder:17865},onboarding:{completed:true}}});
    if(url.pathname==='/api/codex/status')return route.fulfill({json:{available:true,connected,account:connected?{email:'image-fixture@example.com',plan:'plus'}:null,login:null,models:[],rateLimits:null,imageGeneration:connected}});
    if(url.pathname==='/v1/images/generations'){
      calls++;body=req.postDataJSON();
      assert(req.headers().authorization==='Bearer klee-image-fixture','Image uses gateway authentication');
      if(mode==='slow')await new Promise(resolve=>{release=resolve});
      if(mode==='error')return route.fulfill({status:429,json:{error:{message:'测试额度不足'}}});
      if(mode==='invalid')return route.fulfill({json:{data:[{b64_json:btoa('<svg>unsafe</svg>')}]}});
      try{return await route.fulfill({json:{data:[{b64_json:png}]}})}catch{/* User cancellation can close the request. */}
    }
    return route.fulfill({json:{accounts:[],models:[],platforms:[],fetchedAt:Date.now()}});
  });
  await page.setViewportSize({width:1440,height:1000});
  await page.goto('about:blank');await page.goto(origin+'/admin/gateway?tab=codex');
  const panel=page.locator('.codex-image-test'),submit=panel.getByRole('button',{name:'生成测试图片',exact:true});
  await panel.getByRole('heading',{name:'出图测试',exact:true}).waitFor();
  const prompt=panel.getByLabel('图片提示词');
  await prompt.fill('  browser test cat  ');await submit.click();
  await panel.getByText('生成完成，可预览并下载图片。',{exact:true}).waitFor();
  assert(calls===1,'Exactly one request');
  assert(JSON.stringify(body)===JSON.stringify({model:'codex/image-generation',prompt:'browser test cat',n:1,response_format:'b64_json'}),'Single-image request payload');
  const image=panel.getByRole('img',{name:'Codex 出图测试结果'});
  assert(await image.evaluate(img=>img.complete&&img.naturalWidth===64),'Returned bytes decode into a real preview');
  const previous=await image.getAttribute('src');assert(previous.startsWith('blob:'),'Preview uses a local Blob URL');
  const downloadPromise=page.waitForEvent('download');await panel.getByRole('link',{name:'下载图片',exact:true}).click();
  const download=await downloadPromise;assert(/^codex-test-\d+\.png$/.test(download.suggestedFilename()),'Download has the correct image extension');
  mode='error';await submit.click();await panel.getByText('测试额度不足',{exact:true}).waitFor();
  assert(await image.getAttribute('src')===previous,'Failure preserves previous image');
  mode='invalid';await submit.click();await panel.getByText('返回的图片格式不受支持。',{exact:true}).waitFor();
  mode='slow';await submit.click();await panel.getByRole('button',{name:'取消生成',exact:true}).waitFor();
  assert(await submit.isDisabled(),'Duplicate submissions are disabled');
  assert(await page.getByRole('button',{name:'更换 ChatGPT 账号',exact:true}).isDisabled(),'Cannot switch account during generation');
  await panel.locator('form').dispatchEvent('submit');
  assert(calls===4,'Programmatic repeated submission is also ignored');
  await panel.getByRole('button',{name:'取消生成',exact:true}).click();
  await panel.getByText('已取消本次出图请求。',{exact:true}).waitFor();release();
  assert(await image.getAttribute('src')===previous,'Cancellation preserves previous image');
  await prompt.fill(' ');assert(await submit.isDisabled(),'Empty prompts do not send requests');
  await prompt.fill('mobile test prompt');
  for(const theme of ['default','klee']){
    if(theme==='klee')await page.getByRole('button',{name:'切换主题',exact:true}).click();
    await page.setViewportSize({width:390,height:844});await panel.scrollIntoViewIfNeeded();
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'No mobile horizontal overflow');
    await panel.screenshot({path:`output/playwright/codex-image-${theme}.png`});
  }
  connected=false;await page.getByRole('button',{name:'刷新状态',exact:true}).click();
  await panel.getByText('请先通过上方网页登录 ChatGPT。',{exact:true}).waitFor();
  assert(await submit.isDisabled(),'Image testing requires login');
  assert(errors.length===0,'No browser errors: '+errors.join('; '));
  return {preview:'passed',download:'passed',errors:'passed',cancel:'passed',duplicate:'passed',mobile:'passed',login:'passed',requests:calls};
}
