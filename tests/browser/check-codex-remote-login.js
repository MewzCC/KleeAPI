async (page) => {
  const origin = new URL(page.url()).origin;
  const errors = [];
  let login = null, fail = true, callbacks = 0, connected = false;
  const official = 'https://auth.openai.com/authorize?state=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback';
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.href === official)
      return route.fulfill({ contentType: 'text/html', body: 'Browser login fixture' });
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
        return route.fulfill({ status: 503, json: { error: { message: '登录请求被拒绝（403）' } } });
      }
      if (req.postDataJSON().method === 'device') throw Error('Unexpected device login');
      login = { id: 'web', status: 'pending', expiresAt: Date.now() + 600000, url: official };
      return json(login);
    }
    if (url.pathname === '/api/codex/login/callback') {
      callbacks++;
      if (req.postDataJSON().id !== 'web' || !req.postDataJSON().url.endsWith('state=fixture')) throw Error('Wrong callback attempt');
      login = { ...login, status: 'completed' };
      return json({ ok: true });
    }
    return json({});
  });
  await page.goto(origin + '/admin/codex?tab=accounts');
  const panel = page.locator('.codex-panel');
  const add = panel.getByRole('button', { name: '添加 ChatGPT 账号' });
  await add.click();
  await panel.getByText(/登录请求被拒绝/).waitFor();
  if (page.context().pages().length !== 1 || await panel.getByText('设备码登录').count())
    throw Error('Unexpected popup or device selector');
  const popup = page.waitForEvent('popup');
  await add.click();
  const tab = await popup;
  await tab.waitForURL(official);
  if (await tab.evaluate(() => !!window.opener)) throw Error('Unsafe popup');
  await tab.close();
  connected = true;
  login = { ...login, status: 'completed' };
  await panel.getByText('fixture@example.org', { exact: true }).waitFor();
  if (callbacks) throw Error('Unnecessary callback submission');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { window.open = () => null; });
  await add.click();
  await panel.getByText('打开官方登录页', { exact: true }).waitFor();
  const paste = state => panel.getByLabel('完整回调地址').evaluate((input, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'http://localhost:1455/auth/callback?code=test&state=' + value);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, state);
  await paste('wrong');
  await panel.getByText(/请复制本次网页登录/).waitFor();
  if (callbacks) throw Error('Mismatched callback sent to server');
  await paste('fixture');
  await panel.locator('.login-callback').waitFor({ state: 'hidden' });
  if (callbacks !== 1 || errors.length) throw Error('Login regression: ' + errors.join(','));
}
