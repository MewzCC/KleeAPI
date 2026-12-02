async (page) => {
  const origin=new URL(page.url()).origin;
  const assert=(value,message)=>{if(!value)throw Error(message);};
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  let plan='plus',fiveHour=98,weekly=100,quotaError=null;
  const quota=value=>value===null?null:{usedPercent:100-value,remainingPercent:value,resetAt:2000000000000};
  await page.context().addInitScript(()=>{if(['127.0.0.1','localhost'].includes(location.hostname))sessionStorage.setItem('klee.gateway','klee-pool-fixture');});
  await page.context().route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(!['127.0.0.1','localhost'].includes(url.hostname))return route.abort();
    if(!url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/v1/'))return route.continue();
    if(url.pathname==='/api/config')return route.fulfill({json:{platform:'gateway',ports:{gateway:18887,workbuddy:18791,trae:17864,qoder:17865},onboarding:{completed:true}}});
    if(url.pathname==='/api/gateway/status')return route.fulfill({json:{
      fetchedAt:Date.now(),platforms:['workbuddy','trae','qoder','codex'].map(platform=>({platform,error:null})),
      accounts:[
        {uid:'workbuddy-fixture',nickname:'WorkBuddy 示例',platform:'workbuddy',region:'cn',enabled:true,status:'ready',remaining:100,limit:100,unit:'credits',models:[{id:'demo'}]},
        {uid:'codex-fixture',nickname:'codex-fixture@example.com',platform:'codex',email:'codex-fixture@example.com',enabled:true,status:weekly===0?'no_credits':'ready',remaining:null,unlimited:false,plan,quotaWindows:{fiveHour:quota(fiveHour),weekly:quota(weekly)},quotaError,models:[{id:'codex/gpt-test'}],inFlight:0},
      ],models:[{id:'workbuddy/cn/demo',availableAccounts:1},{id:'codex/gpt-test',availableAccounts:weekly===0||quotaError?0:1}],
    }});
    return route.fulfill({json:{accounts:[],models:[],platforms:[],data:[],fetchedAt:Date.now()}});
  });
  await page.setViewportSize({width:1440,height:1000});
  await page.goto('about:blank');await page.goto(origin+'/admin/gateway?tab=pool#theme=default');
  const summary=page.locator('.codex-quota-summary'),row=page.locator('.account-row').filter({has:summary});
  await summary.getByText('Plus',{exact:true}).waitFor();
  await page.waitForFunction(()=>Math.round(document.querySelector('.sidebar').getBoundingClientRect().width)===228);
  await summary.getByLabel('5 小时额度',{exact:true}).getByText('剩余 98%',{exact:true}).waitFor();
  await summary.getByLabel('周额度',{exact:true}).getByText('剩余 100%',{exact:true}).waitFor();
  assert((await summary.getByLabel('5 小时额度',{exact:true}).textContent()).includes('重置：'),'Five-hour reset time is shown');
  assert(!(await row.textContent()).includes('余额'),'Codex does not display a fake credit balance');
  assert((await page.locator('.account-row').filter({hasText:'WorkBuddy 示例'}).textContent()).includes('余额'),'Existing credit providers retain their balance display');
  await page.screenshot({path:'output/playwright/codex-pool-desktop.png',fullPage:true});
  const refresh=page.getByRole('button',{name:'刷新号池',exact:true});
  plan='free';fiveHour=null;weekly=80;await refresh.click();
  await summary.getByText('Free',{exact:true}).waitFor();
  await summary.getByLabel('5 小时额度',{exact:true}).getByText('额度未知',{exact:true}).waitFor();
  assert(await summary.getByLabel('5 小时额度',{exact:true}).locator('.el-progress').count()===0,'Missing quota is not drawn as zero or full');
  await summary.getByLabel('周额度',{exact:true}).getByText('剩余 80%',{exact:true}).waitFor();
  weekly=0;await refresh.click();await row.getByText('暂不可调度',{exact:true}).waitFor();
  await summary.getByLabel('周额度',{exact:true}).getByText('剩余 0%',{exact:true}).waitFor();
  plan='unknown';weekly=null;quotaError='额度暂时无法读取';await refresh.click();
  await summary.getByText('套餐未知',{exact:true}).waitFor();
  assert(await summary.getByText('额度未知',{exact:true}).count()===2,'Unavailable windows stay unknown');
  await row.getByText('额度：额度暂时无法读取',{exact:true}).waitFor();
  plan='pro';fiveHour=98;weekly=100;quotaError=null;await refresh.click();await summary.getByText('Pro',{exact:true}).waitFor();
  for(const theme of ['default','klee']){
    if(theme==='klee')await page.getByRole('button',{name:'切换主题'}).click();
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(()=>Math.round(document.querySelector('.sidebar').getBoundingClientRect().width)===390);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Pool quota cards fit mobile width');
    await page.screenshot({path:`output/playwright/codex-pool-mobile-${theme}.png`,fullPage:true});
  }
  assert(errors.length===0,'No browser runtime errors: '+errors.join('; '));
  return {plans:'Free/Plus/Pro passed',fiveHour:'passed',weekly:'passed',unknown:'passed',exhausted:'passed',mobile:'passed'};
}
