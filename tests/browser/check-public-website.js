async (page) => {
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  const base = 'http://127.0.0.1:18990';
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push({ url: request.url(), method: request.method() }));
  await page.context().addInitScript(() => {
    window.__siteCspViolations = [];
    document.addEventListener('securitypolicyviolation', event => window.__siteCspViolations.push(event.violatedDirective));
  });
  await page.context().route('**/*', async route => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname)) return route.abort();
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, headers: { ...response.headers(), 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" } });
  });
  await page.setViewportSize({ width: 1440, height: 1040 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // 虚构数据仅存在于离线测试，公开页面没有演示模式或测试账号。
  const stamp = new Date().toISOString();
  const data = { version: 2, generatedAt: stamp, modelsUpdatedAt: stamp,
    channels: ['Klee-W', 'Klee-T', 'Klee-Q'].map(id => ({ id, state: 'available', updatedAt: stamp, balances: [{ region: 'cn', unit: '积分', remaining: 12860.5, knownAccounts: 2, unknownAccounts: 0, unlimitedAccounts: 0 }] })),
    gpt: { state: 'unavailable', updatedAt: stamp, accounts: [] },
    models: ['Klee/one', 'Klee/two', 'Klee/three', 'Klee/demo-gpt', 'Klee/image-generation', 'Klee/six', 'Klee/seven', 'Klee/eight', 'Klee/nine'].map((id, index) => ({ id, name: 'Test model ' + (index + 1), channel: ['Klee-T','Klee-Q','Klee-W','Klee-C','Klee-C','Klee-W','Klee-Q','Klee-W','Klee-T'][index], available: true })) };
  await page.context().route('**/site-data.json', route => route.fulfill({ json: data }));
  await page.goto(base + '/?demo=1');
  await page.getByText('GPT 未接入，暂无账号和额度。', { exact: true }).waitFor();
  assert(await page.locator('#gpt-grid .gpt-card').count() === 0, 'An empty GPT pool never creates fake accounts');
  assert(!/workbuddy|trae|qoder/i.test(await page.locator('body').innerText()), 'Only Klee channel branding is visible');
  assert(await page.locator('#model-rows tr').count() === 8, 'Model catalog paginates');
  await page.locator('#next-page').click();
  assert(await page.locator('#model-rows tr').count() === 1, 'Second page has the remaining model');
  await page.locator('[data-platform="Klee-C"]').click();
  assert(await page.locator('#model-rows tr').count() === 2, 'GPT model filter works');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.getByRole('button', { name: '复制模型 ID：Klee/demo-gpt', exact: true }).click();
  await page.getByText('模型 ID 已复制', { exact: true }).waitFor();
  assert(await page.evaluate(() => navigator.clipboard.readText()) === 'Klee/demo-gpt', 'Copy the complete ID');
  await page.locator('[data-platform="all"]').click();
  await page.locator('#model-search').fill('no-such-model');
  await page.getByText('没有找到匹配的模型，试试其他关键词。', { exact: true }).waitFor();
  await page.locator('#model-search').fill('');
  await page.locator('#toast').waitFor({ state: 'hidden' });
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: 'output/playwright/public-website-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'No page overflow on mobile');
  await page.getByRole('link', { name: 'GPT 额度', exact: true }).click();
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: 'output/playwright/public-website-mobile.png', fullPage: true });

  data.gpt.state = 'available';
  data.gpt.accounts = [{ label: 'GPT 通道 1', plan: 'plus', state: 'available', fiveHour: { remainingPercent: 65, resetAt: new Date(Date.now() + 3600000).toISOString() }, weekly: null }];
  data.models[0].name = '<img src=x onerror="window.__publicXss=true">';
  await page.context().route('**/site-data.json', route => route.fulfill({ json: data }));
  await page.goto(base + '/');
  await page.getByText(data.models[0].name, { exact: true }).waitFor();
  assert(await page.locator('#models img').count() === 0 && !await page.evaluate(() => window.__publicXss), 'Snapshot strings cannot execute HTML');
  await page.locator('#platform-grid').getByText('12,860.5', { exact: false }).first().waitFor();
  await page.locator('#gpt-grid').getByText('剩余 65%', { exact: true }).waitFor();
  await page.locator('#gpt-grid').getByText('额度未知', { exact: true }).waitFor();
  assert(!requests.some(row => row.url.includes('/demo.json')), 'Legacy demo URL never loads fake data');
  data.version = 1;
  await page.reload();
  await page.getByText('展示数据暂不可用或已过期，请等待本机恢复同步。', { exact: true }).waitFor();
  data.version = 2;

  const old = new Date(Date.now() - 600000).toISOString();
  for (const channel of data.channels) channel.updatedAt = old;
  data.gpt.updatedAt = old; data.modelsUpdatedAt = old;
  await page.reload();
  await page.locator('#gpt-grid .gpt-card').first().waitFor();
  assert(await page.locator('#gpt-grid progress').count() === 0, 'Expired quotas never show full or stale bars');
  assert(!(await page.locator('#platform-grid').innerText()).includes('12,860.5'), 'Expired platform amounts are hidden');
  assert((await page.locator('#model-rows').innerText()).includes('状态未知'), 'Stale model source stays unknown even if wrapper timestamp is new');
  await page.context().route('**/site-data.json', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.reload();
  await page.getByText('展示数据暂不可用或已过期，请等待本机恢复同步。', { exact: true }).waitFor();
  assert(await page.locator('#model-rows tr').count() === 0, 'Failure clears the previously available catalog');
  assert(requests.every(request => request.method === 'GET' && !/\/(?:api|v1|codex\/v1)\//.test(new URL(request.url).pathname)), 'The site never sends private or paid requests');
  assert(!errors.length, errors.join('; '));
  assert(!(await page.evaluate(() => window.__siteCspViolations)).length, 'The static site works under strict CSP');
  return 'PASS: Klee branding, no fabricated GPT accounts, no demo fallback, version-1 rejection, search/filter/copy, GPT windows, stale/failure states, strict CSP and responsive layout.';
}
