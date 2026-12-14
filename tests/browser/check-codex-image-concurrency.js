async (page) => {
  const origin=new URL(page.url()).origin,errors=[];
  let limit=1000;
  page.on('pageerror',error=>errors.push(error.message));
  await page.context().addInitScript(()=>{
    sessionStorage.setItem('klee.gateway','klee-image-concurrency-fixture');
    localStorage.setItem('klee.theme','default');
  });
  await page.context().route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(!['127.0.0.1','localhost'].includes(url.hostname))return route.abort();
    if(!url.pathname.startsWith('/api/')&&!url.pathname.includes('/v1/'))return route.continue();
    if(url.pathname==='/api/config')return route.fulfill({json:{platform:'gateway',ports:{gateway:18887,workbuddy:18791,trae:17864,qoder:17865},onboarding:{completed:true}}});
    if(url.pathname==='/api/codex/status')return route.fulfill({json:{available:true,connected:false,accounts:[],models:[],imageGeneration:false,inFlight:0,concurrencyLimit:limit===12?6:0,imageConcurrencyLimit:limit}});
    return route.fulfill({json:{accounts:[],models:[],platforms:[],data:[],fetchedAt:Date.now()}});
  });
  await page.goto(origin+'/admin/codex?tab=accounts#theme=default');
  const intro=page.locator('.codex-account-intro');
  await intro.getByText('文本对话不设本地并发上限；生图最多 1000 个并发',{exact:false}).waitFor();
  for(const value of [12,0]){
    limit=value;
    await page.locator('.codex-panel').getByRole('button',{name:'刷新状态',exact:true}).click();
    await page.waitForFunction(expected=>document.querySelector('.codex-account-intro')?.textContent.includes(expected),value===0?'生图不设本地并发上限':'文本对话最多 6 个并发；生图最多 12 个并发');
  }
  for(const theme of ['default','klee']){
    if(theme==='klee')await page.getByRole('button',{name:'切换主题',exact:true}).click();
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:900});
      if(!await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))throw Error('Concurrency description overflows');
      await page.screenshot({path:`output/playwright/codex-image-concurrency-${theme}-${width}.png`,fullPage:true});
    }
  }
  if(errors.length)throw Error(errors.join('; '));
  return {default1000:'passed',configured12:'passed',unbounded:'passed',themes:'passed',mobile:'passed'};
}
