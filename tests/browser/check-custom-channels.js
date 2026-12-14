async page => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => sessionStorage.setItem('klee.gateway', 'klee-offline-fixture'));
  await page.route('**/*', route => new URL(route.request().url()).origin === 'http://127.0.0.1:18943' ? route.continue() : route.abort());
  await page.goto('http://127.0.0.1:18943/admin/custom');
  const button = name => page.getByRole('button', { name, exact: true });
  await page.locator('.platform-switcher a.current').getByText('自定义渠道').waitFor();
  await button('＋ 添加渠道').click();
  await page.getByPlaceholder('例如：日常中转站').fill('Fixture');
  await page.getByPlaceholder('https://api.example.com/v1').fill('https://fixture.example.com/v1');
  await page.locator('textarea').fill('test-first\ntest-second');
  await page.locator('.el-dialog .el-switch').first().click();
  await button('保存并拉取模型').click();
  await button('管理密钥与映射').click();
  await page.getByPlaceholder('vendor/Original').fill('Shared');
  await button('保存更改').click();
  await page.locator('.el-dialog').waitFor({ state: 'hidden' });
  const models = await page.evaluate(async () => (await fetch('/v1/models', { headers: { Authorization: 'Bearer klee-offline-fixture' } })).json());
  if (models.data[0]?.id !== 'Klee/Shared' || models.data[0].availableAccounts !== 2) throw Error('Model mapping was not saved');
  await button('切换主题').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('管理密钥与映射').click();
  await page.getByPlaceholder('vendor/Original').waitFor();
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error('Mobile overflow');
  if (errors.length) throw Error(errors.join(', '));
  return { mapping: true, mobile: true, keys: 2 };
}
