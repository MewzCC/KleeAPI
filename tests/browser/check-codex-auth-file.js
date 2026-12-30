async (page) => {
  const origin = new URL(page.url()).origin;
  const auth = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {
    id_token: 'fake.id.value', access_token: 'fake.access.value', refresh_token: 'fixture-refresh', account_id: 'fixture-id',
  }, last_refresh: '2026-01-02T00:00:00.000Z' };
  const masked = { ...auth, tokens: Object.fromEntries(Object.keys(auth.tokens).map(name => [name, '****'])) };
  const serialized = JSON.stringify(auth);
  const errors = [];
  let imported = false, full = 0;
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.fixtureCopy = text; } } });
  });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/config') return json({ platform: 'gateway', adminLogin: true,
      ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 }, onboarding: { completed: true } });
    if (url.pathname === '/api/codex/status') return json({ available: true, connected: imported, models: [],
      accounts: imported ? [{ uid: 'abc', enabled: true, connected: true, account: { email: 'fixture@example.org' } }] : [] });
    if (url.pathname === '/api/codex/accounts/import') {
      if (req.method() !== 'POST' || req.postData() !== serialized) throw Error('Unexpected import shape');
      imported = true;
      return json({ uid: 'abc' });
    }
    if (url.pathname === '/api/codex/accounts/abc/export') {
      if (!req.postDataJSON().reveal) return json(masked);
      if (req.postDataJSON().password !== 'offline') return route.fulfill({ status: 401,
        json: { error: { code: 'invalid_admin_credentials', message: '账号或密码错误' } } });
      full++;
      return json(auth);
    }
    return json({});
  });
  await page.goto(origin + '/admin/codex?tab=accounts');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('导入 JSON').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('auth.json 内容').fill('{bad');
  await button('导入账号').click();
  await dialog.getByText(/JSON 格式错误/).waitFor();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'auth.json', mimeType: 'application/json', buffer: Buffer.from(serialized) });
  await button('导入账号').click();
  await page.getByText('fixture@example.org', { exact: true }).waitFor();
  await button('导出 JSON').click();
  const pre = dialog.locator('pre');
  await pre.waitFor();
  if (full || (await pre.textContent()).includes('fixture-refresh')) throw Error('Preview leaks a credential');
  const password = dialog.getByLabel('确认管理员密码');
  await password.fill('wrong');
  await button('预览').click();
  await dialog.getByText('账号或密码错误').waitFor();
  await password.fill('offline');
  await button('预览').click();
  await button('隐藏').waitFor();
  await button('复制').click();
  if (JSON.stringify(JSON.parse(await page.evaluate(() => window.fixtureCopy))) !== serialized) throw Error('Copy mismatch');
  const pending = page.waitForEvent('download');
  await button('下载').click();
  const download = await pending;
  if (download.suggestedFilename() !== 'auth.json') throw Error('Wrong filename');
  const stream = await download.createReadStream();
  let text = '';
  for await (const chunk of stream) text += chunk;
  if (JSON.stringify(JSON.parse(text)) !== serialized) throw Error('Download mismatch');
  await download.delete();
  await button('隐藏').click();
  await page.setViewportSize({ width: 390, height: 844 });
  if ((await pre.textContent()).includes('fixture-refresh') || full !== 1 || errors.length) throw Error('Preview failed ' + errors.join(','));
  if (await dialog.evaluate(el => el.scrollWidth > window.innerWidth)) throw Error('Dialog overflow');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}
