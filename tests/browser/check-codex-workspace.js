async page => {
  const origin=new URL(page.url()).origin,assert=(value,message)=>{if(!value)throw Error(message)};
  const errors=[],requests=[],chats=[];let mode='normal',release,connected=true;
  page.on('pageerror',error=>errors.push(error.message));
  await page.context().addInitScript(()=>{if(!['127.0.0.1','localhost'].includes(location.hostname))return;if(localStorage.getItem('klee.codex-test.clearKey'))sessionStorage.removeItem('klee.gateway');else sessionStorage.setItem('klee.gateway','klee-codex-workspace-fixture');localStorage.setItem('klee.theme','default');localStorage.removeItem('klee.sidebar.collapsed');});
  await page.context().route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(!['127.0.0.1','localhost'].includes(url.hostname))return route.abort();
    if(!url.pathname.startsWith('/api/')&&!url.pathname.includes('/v1/'))return route.continue();
    requests.push(url.pathname);
    if(url.pathname==='/api/config')return route.fulfill({json:{platform:'gateway',ports:{gateway:18887,workbuddy:18791,trae:17864,qoder:17865},onboarding:{completed:true}}});
    const models=connected?[{id:'Klee/gpt-test',name:'GPT Test'},{id:'Klee/gpt-second',name:'Second Model'},{id:'Klee/image-generation'}]:[];
    if(url.pathname==='/api/gateway/model-health')return route.fulfill({json:{job:null,models:models.map(model=>({
      ...model,platform:'codex',platforms:['codex'],enabled:true,canEnable:true,testable:true,status:'unknown',availableAccounts:1,
    }))}});
    if(url.pathname==='/api/codex/status')return route.fulfill({json:{available:true,connected,login:null,models,imageGeneration:connected,
      accounts:connected?[{uid:'fixture',enabled:true,connected,models,account:{email:'workspace-fixture@example.com',plan:'plus'},
        quotaWindows:{fiveHour:{usedPercent:20,remainingPercent:80,resetAt:2000000000000},weekly:{usedPercent:5,remainingPercent:95,resetAt:2000100000000}}}]:[]}});
    if(url.pathname==='/codex/v1/chat/completions'){
      const body=req.postDataJSON();chats.push(body);assert(req.headers().authorization==='Bearer klee-codex-workspace-fixture','Tests use the saved gateway key');assert(body.model.startsWith('Klee/'),'Only Codex models');assert(body.max_tokens===undefined,'No unsupported max_tokens');
      if(mode==='slow')await new Promise(resolve=>{release=resolve});
      if(mode==='error')return route.fulfill({status:429,json:{error:{message:'当前账号测试额度不足'}}});
      const reply='来自 ChatGPT 的测试回复';
      try{return await route.fulfill(body.stream?{contentType:'text/event-stream',body:'data: '+JSON.stringify({choices:[{delta:{content:reply},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n'}:{json:{choices:[{message:{role:'assistant',content:reply},finish_reason:'stop'}]}})}catch{/* Cancellation may close the offline request. */}
    }
    if(url.pathname==='/v1/chat/completions')throw Error('Dedicated workspace must not use aggregate chat');
    return route.fulfill({json:{accounts:[],models:[],platforms:[],fetchedAt:Date.now()}});
  });
  await page.setViewportSize({width:1440,height:1000});await page.goto('about:blank');await page.goto(origin+'/admin');
  const card=page.locator('.home-platform').filter({has:page.getByRole('heading',{name:'ChatGPT / Codex',exact:true})});
  assert(await card.count()===1,'The portal has its own ChatGPT platform card');
  assert(await page.locator('.home-platform').count()===5,'All five platform cards');
  await card.getByRole('link',{name:'进入工作空间',exact:true}).click();await page.waitForURL('**/admin/codex');
  const nav=page.getByRole('navigation',{name:'工作空间导航'});
  assert(JSON.stringify(await nav.getByRole('button').allTextContents()).includes('对话测试'),'Dedicated chat menu');
  for(const label of ['跨平台号池','签到中心','自动模型'])assert(await nav.getByRole('button',{name:label,exact:true}).count()===0,'No unrelated menu: '+label);
  await page.getByText('已连接 ChatGPT',{exact:true}).waitFor();
  await page.getByLabel('ChatGPT 套餐').getByText('Plus',{exact:true}).waitFor();
  assert(!requests.includes('/api/gateway/status')&&!requests.includes('/api/accounts'),'Standalone workspace never queries other platforms');
  await nav.getByRole('button',{name:'模型目录',exact:true}).click();
  const catalog=page.getByRole('region',{name:'模型可用性管理'});
  await catalog.getByText('Klee/gpt-second',{exact:true}).first().waitFor();
  assert(await catalog.locator('tbody tr').filter({hasText:'Klee/gpt-'}).count()===2,'Both text models are in the catalog');
  await catalog.getByRole('textbox',{name:'搜索模型'}).fill('second');assert(await catalog.locator('tbody tr').count()===1,'Model search works');
  await catalog.getByRole('button',{name:'使用',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'API 测试聊天'});await dialog.waitFor();
  await dialog.getByRole('textbox',{name:'测试消息',exact:true}).fill('第一轮');await dialog.getByRole('button',{name:'发送',exact:true}).click();await dialog.getByText('请求已完成。',{exact:true}).waitFor();
  await dialog.getByRole('textbox',{name:'测试消息',exact:true}).fill('第二轮');await dialog.getByRole('button',{name:'发送',exact:true}).click();await dialog.getByText('请求已完成。',{exact:true}).waitFor();
  assert(chats[0].model==='Klee/gpt-second'&&chats[1].messages.length===3,'Selected model and completed conversation history are reused');
  mode='error';await dialog.getByRole('textbox',{name:'测试消息',exact:true}).fill('失败请求');await dialog.getByRole('button',{name:'发送',exact:true}).click();await dialog.getByText(/当前账号测试额度不足/).waitFor();
  mode='slow';await dialog.getByRole('textbox',{name:'测试消息',exact:true}).fill('停止请求');await dialog.getByRole('button',{name:'发送',exact:true}).click();await dialog.getByRole('button',{name:'停止',exact:true}).click();await dialog.getByText('已停止生成；未完成的回复不会加入上下文。',{exact:true}).waitFor();release();mode='normal';
  await dialog.getByRole('button',{name:'Close this dialog'}).click();
  await page.locator('.guide-form .el-switch').click();
  await page.getByRole('button',{name:'开始对话测试',exact:true}).click();await dialog.getByRole('textbox',{name:'测试消息',exact:true}).fill('普通响应');await dialog.getByRole('button',{name:'发送',exact:true}).click();await dialog.getByText('请求已完成。',{exact:true}).waitFor();assert(chats.at(-1).stream===false,'Non-streaming also works');
  await dialog.getByRole('button',{name:'Close this dialog'}).click();
  await nav.getByRole('button',{name:'额度监控',exact:true}).click();await page.getByRole('heading',{name:/^5 小时额度/}).waitFor();await page.getByText('已用 20%',{exact:true}).waitFor();
  await nav.getByRole('button',{name:'账号管理',exact:true}).click();await page.getByRole('button',{name:'重新登录此账号',exact:true}).waitFor();
  await nav.getByRole('button',{name:'出图测试',exact:true}).click();await page.getByRole('button',{name:'生成测试图片',exact:true}).waitFor();
  for(const endpoint of ['/responses','/chat/completions'])await page.locator('.codex-panel').getByText(endpoint,{exact:true}).waitFor();
  await nav.getByRole('button',{name:'连接设置',exact:true}).click();assert((await page.locator('.page-content').textContent()).includes('/codex/v1'),'Exclusive API base is shown');
  for(const theme of ['default','klee']){
    if(theme==='klee')await page.getByRole('button',{name:'切换主题',exact:true}).click();
    await page.setViewportSize({width:390,height:844});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'No mobile overflow');
    await page.screenshot({path:`output/playwright/codex-workspace-mobile-${theme}.png`,fullPage:true});
  }
  await page.setViewportSize({width:1440,height:1000});await page.reload();await nav.getByRole('button',{name:'连接设置',exact:true}).waitFor();assert(new URL(page.url()).pathname==='/admin/codex','Refresh retains independent platform');
  await page.goto(origin+'/admin/codex#gateway=klee-new-candidate');await nav.getByRole('button',{name:'账号管理',exact:true}).waitFor();
  assert(!requests.includes('/api/gateway/status'),'Fragment-key verification remains Codex-only');
  await page.evaluate(()=>localStorage.setItem('klee.codex-test.clearKey','1'));
  await page.goto(origin+'/admin/gateway?tab=codex#gateway=klee-codex-workspace-fixture');await page.waitForURL('**/admin/codex');
  await page.locator('.console-workspace.codex').waitFor();
  assert(await page.evaluate(()=>sessionStorage.getItem('klee.gateway')==='klee-codex-workspace-fixture'),'Legacy redirect preserves incoming key until initialization');
  assert(errors.length===0,'No browser errors: '+errors.join('; '));
  return {portal:'passed',navigation:'passed',standalone:'passed',models:'passed',chat:'passed',context:'passed',cancel:'passed',quota:'passed',mobile:'passed',legacy:'passed',calls:chats.length};
}
