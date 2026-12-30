async (page) => {
  const origin = new URL(page.url()).origin;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let missingChart = true;
  const record = {
    id: 'usage-test', startedAt: Date.now(), model: 'Klee/test-model', platform: 'codex',
    account: 'fixture', status: 'success', httpStatus: 200, durationMs: 1220, attempts: 1,
    inputTokens: 11, outputTokens: 22, totalTokens: 33, credits: null,
  };
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (missingChart && /\/assets\/GatewayUsageChart-.*\.js$/.test(url.pathname)) {
      return route.fulfill({ status: 404, body: 'missing' });
    }
    if (url.pathname === '/api/config') return route.fulfill({ json: {
      adminLogin: true, platform: 'gateway',
      ports: { gateway: Number(url.port), trae: 17974, qoder: 17975, workbuddy: 18901 },
      onboarding: { completed: true },
    } });
    if (url.pathname === '/api/gateway/usage') return route.fulfill({ json: {
      records: [record], limit: 2000, settings: { mode: 'stats', retentionDays: 30 }, storedConversations: 0,
    } });
    if (/^\/(api|v1)\//.test(url.pathname)) return route.fulfill({ json: {
      accounts: [], models: [], platforms: [], fetchedAt: Date.now(), data: [],
    } });
    return route.continue();
  });
  await page.goto(origin + '/admin/gateway?tab=usage');
  const reload = page.getByRole('button', { name: '重新加载页面' });
  await reload.waitFor();
  await page.locator('.usage-stats').getByText('33', { exact: true }).waitFor();
  await page.locator('.usage-records').getByText(record.model).first().waitFor();
  missingChart = false;
  await reload.click();
  await page.locator('.usage-panel canvas').first().waitFor();
  if (await reload.isVisible() || errors.length) throw Error('图表恢复失败 ' + errors.join(', '));
}
