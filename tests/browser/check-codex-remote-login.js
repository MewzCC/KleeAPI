async (page) => {
  const origin = new URL(page.url()).origin;
  const errors = [];
  let login = null, fail = true, callbacks = 0, connected = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.href === 'https://auth.openai.com/codex/device')
      return route.fulfill({ contentType: 'text/html', body: 'Device login fixture' });
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/config') return json({ adminLogin: true, platform: 'gateway',
      ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 }, onboarding: { completed: true } });
    if (url.pathname === '/api/codex/status') return json({ login, available: true, connected, models: [],
      accounts: connected ? [{ uid: 'fixture', enabled: true, connected, account: { email: 'fixture@example.org' } }] : [] });
    if (url.pathname === '/api/codex/login') {
      if (req.method() === 'GET') return json({ login });
      if (req.method() === 'DELETE') { login = null; return json({ ok: true }); }
      if (fail) {
        fail = false;
        return route.fulfill({ status: 503, json: { error: { message: '设备码请求被拒绝（403）' } } });
      }
      const device = req.postDataJSON().method === 'device';
      login = { id: device ? 'device' : 'web', status: 'pending', expiresAt: Date.now() + 600000,
        ...(device ? { url: 'https://auth.openai.com/codex/device', userCode: 'TEST-1234' }
          : { url: 'https://auth.openai.com/authorize?state=fixture' }) };
      return json(login);
    }
    if (url.pathname === '/api/codex/login/callback') {
      callbacks++;
      if (req.postDataJSON().id !== 'web') throw Error('Wrong callback attempt');
      login = { ...login, status: 'completed' };
      return json({ ok: true });
    }
    return json({});
  });
  await page.goto(origin + '/admin/codex?tab=accounts');
  const panel = page.locator('.codex-panel');
  const add = panel.getByRole('button', { name: '添加 ChatGPT 账号' });
  await add.click();
  await panel.getByText(/设备码请求被拒绝/).waitFor();
  await add.click();
  await panel.getByText('TEST-1234', { exact: true }).waitFor();
  if (page.context().pages().length !== 1 || await panel.locator('.login-callback').count())
    throw Error('Device login opened a blank tab or requested a callback');
  const popup = page.waitForEvent('popup');
  await panel.getByText('打开官方登录页', { exact: true }).click();
  const tab = await popup;
  await tab.waitForURL('https://auth.openai.com/codex/device');
  if (await tab.evaluate(() => !!window.opener)) throw Error('Unsafe popup');
  await tab.close();
  connected = true;
  login = { ...login, userCode: undefined, status: 'completed' };
  await panel.getByText('fixture@example.org', { exact: true }).waitFor();
  if (callbacks) throw Error('Device flow submitted a manual callback');
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.getByText('网页登录', { exact: true }).first().click();
  await add.click();
  await panel.getByLabel('完整回调地址').fill('http://localhost:1455/auth/callback?code=test&state=fixture');
  await panel.getByRole('button', { name: '提交回调' }).click();
  await panel.locator('.login-callback').waitFor({ state: 'hidden' });
  if (callbacks !== 1 || errors.length) throw Error('Login regression: ' + errors.join(','));
}
