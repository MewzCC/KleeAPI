async page => {
  page.setDefaultTimeout(5000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  const tasks = [];
  let failSave = false;
  const snapshot = () => ({ tasks, running: false, timezone: 'Asia/Shanghai', warning: '' });
  await page.context().addInitScript(() => {
    for (const platform of ['gateway', 'workbuddy', 'trae', 'qoder']) sessionStorage.setItem('klee.' + platform, 'klee-test-schedules');
    localStorage.removeItem('klee.sidebar.collapsed');
  });
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/v1/')) return route.continue();
    const json = data => route.fulfill({ json: data });
    const platform = { 18887: 'gateway', 18791: 'workbuddy', 17864: 'trae', 17865: 'qoder' }[url.port];
    if (url.pathname === '/api/config') return json({ platform, ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 }, onboarding: { completed: true } });
    if (url.pathname.startsWith('/api/checkin/schedules')) {
      const method = route.request().method();
      if (method === 'GET') return json(snapshot());
      const body = method === 'DELETE' ? undefined : route.request().postDataJSON();
      writes.push({ path: url.pathname, method, body });
      if (failSave) return route.fulfill({ status: 503, json: { error: { message: '保存失败，请重试。' } } });
      if (method === 'POST' && url.pathname === '/api/checkin/schedules') {
        tasks.push({ id: 'test-task', ...body, running: false, nextRunAt: Date.now() + 86400000, lastRun: null });
        return json(snapshot());
      }
      const task = tasks.find(task => task.id === url.pathname.split('/')[4]);
      if (method === 'PATCH') Object.assign(task, body, { nextRunAt: body.enabled === false ? null : Date.now() + 86400000 });
      if (method === 'DELETE') tasks.splice(tasks.indexOf(task), 1);
      if (url.pathname.endsWith('/run')) task.lastRun = { status: 'success', startedAt: Date.now(), finishedAt: Date.now(), total: 2, claimed: 1, already: 1, skipped: 0, attention: 0 };
      return json(snapshot());
    }
    if (url.pathname === '/api/checkin' && route.request().method() === 'POST') {
      writes.push({ platform, method: 'POST', path: url.pathname, body: route.request().postDataJSON() });
      return json({ accounts: [{ uid: 'first', status: 'claimed' }, { uid: 'second', status: 'already' }], platforms: [] });
    }
    if (url.pathname === '/api/gateway/status') return json({ accounts: [], models: [], platforms: [] });
    if (url.pathname === '/api/accounts' || url.pathname === '/api/checkin') return json({ accounts: [], platforms: [] });
    return json({});
  });
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto('http://127.0.0.1:18887/admin/gateway?tab=schedules');
  await page.getByRole('navigation', { name: '工作空间导航' }).getByRole('button', { name: '定时任务', exact: true }).waitFor();
  await page.getByRole('button', { name: '创建第一个任务', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: '新建签到任务', exact: true });
  await dialog.getByRole('textbox', { name: '任务名称' }).fill('每日一键签到');
  assert(await dialog.locator('.el-checkbox.is-checked').count() === 3, 'A new task defaults to one-click check-in for all three platforms');
  await dialog.locator('.el-date-editor').click();
  await page.getByRole('list').nth(0).getByRole('listitem').filter({ hasText: /^04$/ }).click();
  await page.getByRole('list').nth(1).getByRole('listitem').filter({ hasText: /^01$/ }).click();
  await page.getByRole('button', { name: '确定', exact: true }).click();
  failSave = true;
  await dialog.getByRole('button', { name: '保存任务', exact: true }).click();
  await dialog.getByText('保存失败，请重试。', { exact: true }).waitFor();
  assert(await dialog.getByRole('textbox', { name: '任务名称' }).inputValue() === '每日一键签到', 'Failed saves preserve the editable task');
  failSave = false;
  await dialog.getByRole('button', { name: '保存任务', exact: true }).click();
  let card = page.getByRole('article', { name: '每日一键签到', exact: true });
  await card.waitFor();
  assert(tasks[0].time === '04:01', 'Selected execution time is saved');
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '编辑签到任务', exact: true });
  await dialog.getByRole('textbox', { name: '任务名称' }).fill('早间任务');
  await dialog.locator('.el-checkbox').filter({ hasText: 'Qoder' }).click();
  await dialog.getByRole('button', { name: '保存任务', exact: true }).click();
  card = page.getByRole('article', { name: '早间任务', exact: true });
  await card.waitFor();
  assert(tasks[0].platforms.join(',') === 'workbuddy,trae', 'Editing can change selected platforms');
  await card.getByRole('button', { name: '停用', exact: true }).click();
  await card.getByText('已停用', { exact: true }).waitFor();
  await card.getByRole('button', { name: '立即签到', exact: true }).click();
  await card.getByText('已完成', { exact: true }).waitFor();
  assert((await card.innerText()).includes('新领取 1'), 'A disabled task can be run immediately and shows counts');
  await page.reload();
  card = page.getByRole('article', { name: '早间任务', exact: true });
  await card.getByText('已停用', { exact: true }).waitFor();
  await card.getByRole('button', { name: '启用', exact: true }).click();
  await card.getByText('已启用', { exact: true }).waitFor();
  await page.screenshot({ path: 'output/playwright/checkin-schedules-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  assert(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'Mobile task cards fit the viewport');
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '新建签到任务', exact: true });
  for (const label of ['WorkBuddy', 'Trae', 'Qoder']) await dialog.locator('.el-checkbox').filter({ hasText: label }).click();
  await dialog.getByRole('button', { name: '保存任务', exact: true }).click();
  await dialog.getByText('请填写任务名称、执行时间，并选择签到平台。', { exact: true }).waitFor();
  assert(tasks.length === 1, 'Empty platform selection is rejected');
  await page.screenshot({ path: 'output/playwright/checkin-schedules-mobile-editor.png', fullPage: true });
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await card.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除定时任务' }).getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '创建第一个任务', exact: true }).waitFor();
  await page.getByRole('button', { name: '一键签到', exact: true }).click();
  await page.getByRole('heading', { name: '本次签到结果' }).waitFor();
  const immediate = writes.find(write => write.path === '/api/checkin');
  assert(immediate.platform === 'gateway' && immediate.body.all === true, 'Top action runs all accounts with one request');
  await page.goto('http://127.0.0.1:18791/admin/workbuddy?tab=schedules');
  await page.getByRole('link', { name: '管理全部定时任务 →' }).waitFor();
  await page.getByRole('button', { name: '一键签到', exact: true }).click();
  await page.getByRole('heading', { name: '本次签到结果' }).waitFor();
  assert(writes.at(-1).platform === 'workbuddy', 'Platform one-click action uses that platform');
  assert(errors.length === 0, errors.join(', '));
  return 'PASS: task creation, editing, pause/resume, deletion, immediate run, one-click check-in, persistence, save retry and mobile editor.';
}
