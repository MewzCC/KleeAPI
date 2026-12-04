async (page) => {
  const origin = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw Error(message); };
  let connected = false, login = null, unavailable = false, canceled = 0;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().addInitScript(() => {
    if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return;
    sessionStorage.setItem('klee.gateway', 'klee-browser-fixture');
    localStorage.setItem('klee.theme', 'default');
  });
  await page.context().route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.hostname === 'auth.openai.com' && url.pathname === '/authorize') return route.fulfill({ contentType: 'text/html', body: '<h1>Offline official-login fixture</h1>' });
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/v1/')) return route.continue();
    if (url.pathname === '/api/config') return route.fulfill({ json: { platform: 'gateway', ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 }, onboarding: { completed: true } } });
    if (url.pathname === '/api/codex/status') return route.fulfill({ json: {
      available: !unavailable, connected, account: connected ? { email: 'browser-fixture@example.com', plan: 'plus' } : null,
      login, models: connected ? [{ id: 'Klee-C/gpt-test', name: 'GPT Test' }, { id: 'Klee-C/image-generation' }] : [],
      rateLimits: connected ? { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 } } : null,
      imageGeneration: connected, ...(unavailable ? { error: { message: '未找到 Codex，请安装官方 CLI' } } : {}),
    } });
    if (url.pathname === '/api/codex/login') {
      if (req.method() === 'DELETE') { canceled++; login = { ...login, status: 'canceled' }; return route.fulfill({ json: { ok: true } }); }
      login = { id: 'browser-login', url: 'https://auth.openai.com/authorize?state=fixture', status: 'pending', expiresAt: Date.now() + 600000 };
      return route.fulfill({ json: login });
    }
    if (url.pathname === '/api/codex/logout') { connected = false; login = null; return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ json: { accounts: [], models: [], platforms: [], fetchedAt: Date.now() } });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('about:blank');
  await page.goto(origin + '/admin/gateway#theme=default');
  const shortcut = page.locator('.platform-switcher').getByRole('link', { name: 'ChatGPT / Codex', exact: true });
  await shortcut.click();
  await page.locator('.console-workspace.codex').waitFor();
  assert(await shortcut.getAttribute('aria-current') === 'page', 'The platform shortcut is highlighted');
  assert(await page.locator('.platform-switcher').getByRole('link', { name: '统一网关', exact: true }).getAttribute('aria-current') === null, 'Only one platform shortcut is current');
  const nav = page.getByRole('navigation', { name: '工作空间导航' });
  await nav.getByRole('button', { name: '账号管理', exact: true }).click();
  const panel = page.locator('.codex-panel');
  await panel.getByRole('heading', { name: 'ChatGPT / Codex', exact: true }).waitFor();
  const popupPromise = page.waitForEvent('popup');
  await panel.getByRole('button', { name: 'ChatGPT 网页登录' }).click();
  const popup = await popupPromise;
  await popup.waitForURL('https://auth.openai.com/authorize?state=fixture');
  assert(await popup.evaluate(() => window.opener === null), 'The official login tab cannot control KleeAPI');
  await popup.close();
  await panel.getByRole('link', { name: '打开官方 ChatGPT 登录页面' }).waitFor();
  assert((await panel.getByRole('link', { name: '打开官方 ChatGPT 登录页面' }).getAttribute('href')).startsWith('https://auth.openai.com/'), 'Only an official login link is shown');
  await panel.getByRole('button', { name: '取消登录', exact: true }).click();
  await panel.getByRole('button', { name: 'ChatGPT 网页登录' }).waitFor({ state: 'visible' });
  assert(canceled === 1, 'Cancel reaches the matching backend login route');
  await page.evaluate(() => { window.open = () => null; });
  await panel.getByRole('button', { name: 'ChatGPT 网页登录' }).click();
  await panel.getByRole('link', { name: '打开官方 ChatGPT 登录页面' }).waitFor();
  connected = true; login = { ...login, status: 'completed' };
  await panel.getByText('browser-fixture@example.com', { exact: true }).waitFor();
  await nav.getByRole('button', { name: '额度监控', exact: true }).click();
  await panel.getByText('已使用 25%', { exact: true }).waitFor();
  await nav.getByRole('button', { name: '出图测试', exact: true }).click();
  assert((await panel.textContent()).includes('Klee-C/image-generation'), 'Image endpoint and bridge model are documented');
  assert((await panel.textContent()).includes('klee-your-key'), 'Examples use a placeholder key');
  assert((await panel.locator('.codex-example').textContent()).includes('Invoke-RestMethod'), 'The copyable example runs in PowerShell');
  await page.screenshot({ path: 'output/playwright/codex-desktop.png', fullPage: true });
  for (const theme of ['default', 'klee']) {
    if (theme === 'klee') await page.getByRole('button', { name: '切换主题' }).click();
    assert(await page.evaluate(() => document.documentElement.classList.contains('klee-theme')) === (theme === 'klee'), 'The actual theme changes');
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal overflow at mobile width');
    await page.screenshot({ path: `output/playwright/codex-mobile-${theme}.png`, fullPage: true });
  }
  await nav.getByRole('button', { name: '账号管理', exact: true }).click();
  await panel.getByRole('button', { name: '退出此接入', exact: true }).click();
  await panel.getByRole('button', { name: 'ChatGPT 网页登录' }).waitFor();
  unavailable = true;
  await panel.getByRole('button', { name: '刷新状态', exact: true }).click();
  await panel.getByText('未找到 Codex，请安装官方 CLI', { exact: true }).waitFor();
  assert(errors.length === 0, 'No browser runtime errors: ' + errors.join('; '));
  return { login: 'passed', cancel: 'passed', limits: 'passed', mobile: 'passed', unavailable: 'passed' };
}
