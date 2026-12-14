async page => {
  const origin = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw Error(message); };
  const models = [{ id: 'Klee/gpt-test', name: 'GPT Test', availableAccounts: 1 }, { id: 'Klee/image-generation', availableAccounts: 1 }];
  const errors = [], chats = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().addInitScript(() => {
    sessionStorage.setItem('klee.gateway', 'klee-prefix-fixture');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__prefixCopied = text; } } });
  });
  await page.context().route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
    if (!url.pathname.startsWith('/api/') && !url.pathname.includes('/v1/')) return route.continue();
    if (url.pathname === '/api/config') return route.fulfill({ json: { platform: 'gateway', ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 }, onboarding: { completed: true } } });
    if (url.pathname === '/api/gateway/model-health') return route.fulfill({ json: { job: null, models: models.map(model => ({
      ...model, platform: 'codex', platforms: ['codex'], enabled: true, canEnable: true, testable: true, status: 'unknown',
    })) } });
    if (url.pathname === '/api/codex/status') return route.fulfill({ json: {
      available: true, connected: true, models, imageGeneration: true,
      accounts: [{ uid: 'fixture', enabled: true, connected: true, account: { email: 'prefix@example.test', plan: 'plus' }, models }],
    } });
    if (url.pathname === '/codex/v1/chat/completions') {
      const body = req.postDataJSON(); chats.push(body);
      assert(body.model === 'Klee/gpt-test', 'Text requests use the new Codex model ID');
      return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"content":"prefix fixture reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/admin/codex?tab=models');
  const catalog = page.getByRole('region', { name: '模型可用性管理' });
  const row = catalog.locator('tr').filter({ hasText: 'Klee/gpt-test' });
  await row.getByRole('button', { name: '复制 ID', exact: true }).click();
  assert(await page.evaluate(() => window.__prefixCopied) === 'Klee/gpt-test', 'Copy returns the new ID');
  await row.getByRole('button', { name: '使用', exact: true }).click();
  const chat = page.getByRole('dialog', { name: 'API 测试聊天' });
  await chat.getByRole('textbox', { name: '测试消息', exact: true }).fill('prefix fixture');
  await chat.getByRole('button', { name: '发送', exact: true }).click();
  await chat.getByText('prefix fixture reply', { exact: true }).waitFor();
  assert(chats.length === 1, 'Send exactly one fixture chat');
  assert(errors.length === 0, 'No page runtime errors');
  return 'PASS: Codex Klee model listing, copying and streamed chat selection.';
}
