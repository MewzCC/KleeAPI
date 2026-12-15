async (page) => {
  const origin = new URL(page.url()).origin;
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const account = {uid:'u1', nickname:'国际账号', region:'global', enabled:true, platform:'workbuddy'};
  const errors = [], starts = [];
  let canceled = 0, restored = false, refreshed = false, result = 'pending';
  page.on('pageerror', error => errors.push(error.message));
  await page.context().addInitScript(() => {
    sessionStorage.setItem('klee.workbuddy', 'klee-test-workbuddy');
    sessionStorage.setItem('klee.gateway', 'klee-test-gateway');
    if (location.pathname === '/admin/workbuddy') window.open = () => null;
  });
  await page.context().route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    const json = body => route.fulfill({json:body});
    if (url.origin === 'https://login.test') return route.fulfill({body:'Mock login',contentType:'text/html'});
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (!path.startsWith('/api/') && !path.startsWith('/v1/')) return url.origin === origin ? route.fallback() : route.abort();
    if (path === '/api/config') return json({platform:'gateway',ports:{gateway:18887,workbuddy:18791,trae:17864,qoder:17865},onboarding:{completed:true}});
    const row = {...account,status:restored ? 'ready' : 'reauth'};
    if (path === '/api/accounts') return json({accounts:[{...account,status:'ready'},{uid:'other',region:'cn',enabled:true,status:'ready'}],activeUid:'other'});
    if (path === '/api/monitor') return json({accounts:[row]});
    if (path === '/api/gateway/status') {
      if (url.searchParams.get('refresh') === '1') refreshed = true;
      return json({accounts:[row,{...row,platform:'trae'}],models:[],platforms:[]});
    }
    if (path.startsWith('/api/login')) {
      if (url.port !== '18791' || req.headers().authorization !== 'Bearer klee-test-workbuddy') errors.push('Wrong platform or key');
      if (req.method() === 'POST') {
        starts.push(req.postDataJSON());
        return json({id:String(starts.length),url:'https://login.test/global'});
      }
      if (req.method() === 'DELETE') { canceled++; return json({ok:true}); }
      if (result === 'ready') restored = true;
      return json({status:result,account:restored ? {...row,status:'ready'} : undefined,message:'登录账号不匹配'});
    }
    return json({accounts:[]});
  });
  const relogin = page.getByRole('button', {name:'重新登录',exact:true});
  const dialog = page.getByRole('dialog', {name:'重新登录 WorkBuddy'});
  const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Horizontal overflow');
  await page.setViewportSize({width:390,height:844});
  await page.goto(origin + '/admin/workbuddy?tab=accounts#theme=klee');
  await relogin.click();
  await dialog.getByText('国际账号 · 国际版').waitFor();
  assert(await dialog.getByRole('link').getAttribute('href') === 'https://login.test/global', 'Blocked popup fallback');
  assert(starts.length === 1 && starts[0].uid === 'u1' && starts[0].region === 'global', 'Targeted region and uid');
  await fits();
  await dialog.getByRole('button', {name:'取消登录'}).click();
  await dialog.waitFor({state:'hidden'});
  assert(canceled === 1, 'Login canceled');
  result = 'failed';
  await relogin.click();
  await page.getByText('登录账号不匹配').waitFor();
  result = 'ready';
  await relogin.click();
  await page.locator('.account-row').filter({hasText:'国际账号'}).getByText('可用',{exact:true}).waitFor();
  assert(await relogin.count() === 0, 'Reauth cleared after success');
  await fits();
  restored = false;
  for (const tab of ['overview','quota']) {
    await page.goto(origin + '/admin/workbuddy?tab=' + tab + '#theme=default');
    await relogin.waitFor();
    await fits();
  }
  await page.setViewportSize({width:1440,height:900});
  await page.goto(origin + '/admin/gateway?tab=pool#theme=default');
  const [popup] = await Promise.all([page.waitForEvent('popup'), relogin.click()]);
  await popup.waitForURL('https://login.test/global');
  assert(await popup.evaluate(() => window.opener === null), 'Login window must be isolated');
  await popup.close();
  await relogin.waitFor({state:'hidden'});
  assert(refreshed && starts.length === 4 && starts.every(body => body.uid === 'u1' && body.region === 'global'), 'Pool refresh and platform isolation');
  result = 'pending';
  await page.goto(origin + '/admin/workbuddy?tab=accounts#theme=default');
  await page.getByRole('button',{name:'添加账号'}).click();
  await page.getByRole('button',{name:'官方登录',exact:true}).click();
  await page.locator('#connect-account .login-status').waitFor();
  assert(starts.length === 5 && starts[4].region === 'cn' && !Object.hasOwn(starts[4],'uid'), 'Ordinary login stays untargeted');
  await page.getByRole('button',{name:'取消登录'}).click();
  await page.locator('#connect-account .login-status').waitFor({state:'hidden'});
  assert(!errors.length,errors.join(', '));
}
