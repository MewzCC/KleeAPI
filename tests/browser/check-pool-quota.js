async (page) => {
  const origin = new URL(page.url()).origin;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const credits = (platform, remaining, limit, unit, region = 'cn') => ({ platform, remaining, limit, unit, region });
  const window = remainingPercent => ({ remainingPercent, usedPercent: 100 - remainingPercent, resetAt: null });
  const gpt = (fiveHour, weekly) => ({ platform: 'codex', quotaWindows: {
    fiveHour: fiveHour === null ? null : window(fiveHour), weekly: window(weekly),
  } });
  let mode = 'ready';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/config') return route.fulfill({ json: {
      adminLogin: true, platform: 'gateway', onboarding: { completed: true },
      ports: { gateway: Number(url.port), trae: 17974, qoder: 17975, workbuddy: 18901 },
    } });
    if (url.pathname === '/api/gateway/status') {
      if (mode === 'error') return route.fulfill({ status: 503, json: { error: 'offline' } });
      const accounts = mode === 'empty' ? [] : [
        credits('workbuddy', url.searchParams.has('refresh') ? 2000 : 2100, 2500, 'credits'),
        credits('workbuddy', 1110, 1500, 'credits'),
        credits('trae', 96.5, 500, '积分'), { platform: 'trae', quotaError: 'offline' },
        credits('qoder', 700, 1000, 'Qoder CN Credits'),
        credits('qoder', 160, 500, 'Qoder Global Credits', 'global'),
        gpt(80, 40), gpt(60, 30), gpt(null, 60),
      ].map((account, index) => ({ uid: String(index), enabled: true, status: 'ready', models: ['test'], ...account }));
      return route.fulfill({ json: { accounts, models: [], platforms: [], fetchedAt: Date.now() } });
    }
    if (/^\/(api|v1)\//.test(url.pathname)) return route.fulfill({ json: {} });
    return route.continue();
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(origin + '/admin/gateway?tab=pool#theme=default');
  const panel = page.locator('.pool-quota');
  await panel.getByText('3,210', { exact: true }).waitFor();
  for (const value of ['140%', '/ 200%', '130%', '/ 300%', '1 个账号额度未知']) {
    await panel.getByText(value, { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: '刷新号池' }).click();
  await panel.getByText('3,110', { exact: true }).waitFor();
  for (const theme of ['default', 'klee']) {
    await page.setViewportSize({ width: 1440, height: 960 });
    if (theme === 'klee') await page.getByRole('button', { name: '切换主题', exact: true }).click();
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 960 });
      const overflow = await panel.evaluate(root => [root, ...root.querySelectorAll('article')].some(el =>
        el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1));
      if (overflow) throw Error(theme + ' quota overflow at ' + width);
      const columns = await panel.locator('article').evaluateAll(cards => new Set(cards.map(card => card.offsetLeft)).size);
      if (columns !== ({ 1440: 4, 1024: 2, 390: 1 })[width]) throw Error(theme + ' quota columns at ' + width);
    }
  }
  mode = 'error';
  await page.getByRole('button', { name: '刷新号池' }).click();
  await page.getByText(/显示上次快照/).waitFor();
  await panel.getByText('3,110', { exact: true }).waitFor();
  mode = 'empty';
  await page.getByRole('button', { name: '刷新号池' }).click();
  await panel.waitFor({ state: 'detached' });
  if (errors.length) throw Error(errors.join(', '));
}
