import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApiError } from './http.mjs';
import { atomicWrite } from './store.mjs';
import { nextTraeCheckin } from './checkin.mjs';

const platforms = ['workbuddy', 'trae', 'qoder'];
const validTime = time => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
const day = time => new Date(time + 8 * 3600000).toISOString().slice(0, 10);
const invalid = () => new ApiError('请填写任务名称、每日时间，并至少选择一个签到平台', 400, 'invalid_schedule');

function settings(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      Object.keys(body).some(key => !['name', 'enabled', 'time', 'platforms'].includes(key)) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80 ||
      typeof body.enabled !== 'boolean' || !validTime(body.time) || !Array.isArray(body.platforms) ||
      !body.platforms.length || body.platforms.some(platform => !platforms.includes(platform)) ||
      new Set(body.platforms).size !== body.platforms.length) throw invalid();
  return { name: body.name.trim(), enabled: body.enabled, time: body.time, platforms: [...body.platforms] };
}

/** 迁入旧版已启用的每日签到，同一时刻的平台合并成一项任务。 */
function legacyTasks(base, traeTime, now) {
  const groups = new Map();
  for (const platform of platforms) {
    const folder = { workbuddy: 'WorkBuddy', trae: 'Trae', qoder: 'Qoder' }[platform];
    let config = { enabled: platform === 'trae' && traeTime !== null, time: traeTime };
    try { config = JSON.parse(readFileSync(join(base, folder + '-Chat', 'data', folder, 'checkin-schedule.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!config.enabled) continue;
    if (!validTime(config.time)) throw invalid();
    if (!groups.has(config.time)) groups.set(config.time, []);
    groups.get(config.time).push(platform);
  }
  return [...groups].map(([time, selected]) => ({ id: randomUUID(), name: '每日签到', enabled: true, time,
    platforms: selected, nextRunAt: nextTraeCheckin(time, now), lastScheduledDay: null, lastRun: null }));
}

/** 网关统一管理任务，签到前持久化投递状态，每项每日自动执行一次。 */
export function createCheckinSchedules({ file, base, traeTime = null, execute, isBusy = () => false, clock = Date.now }) {
  let tasks = [], warning = '', timer, pending, runningId = null, started = false, closed = false;
  try {
    if (file) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        if (saved.version !== 2 || !Array.isArray(saved.tasks) || saved.tasks.length > 50) throw invalid();
        const ids = new Set();
        tasks = saved.tasks.map(task => {
          const config = settings({ name: task.name, enabled: task.enabled, time: task.time, platforms: task.platforms });
          if (typeof task.id !== 'string' || !/^[a-f\d-]{36}$/.test(task.id) || ids.has(task.id) ||
              (task.enabled ? !Number.isSafeInteger(task.nextRunAt) || task.nextRunAt <= 0 : task.nextRunAt !== null) ||
              (task.lastScheduledDay !== null && !/^\d{4}-\d{2}-\d{2}$/.test(task.lastScheduledDay)) ||
              (task.lastRun !== null && (!task.lastRun || !Number.isSafeInteger(task.lastRun.startedAt)))) throw invalid();
          ids.add(task.id);
          const lastRun = task.lastRun?.status === 'running'
            ? { ...task.lastRun, status: 'interrupted', message: '上次执行期间服务退出，请到签到中心核对结果。' } : task.lastRun;
          return { id: task.id, ...config, nextRunAt: task.nextRunAt, lastScheduledDay: task.lastScheduledDay, lastRun };
        });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        tasks = legacyTasks(base, traeTime, clock());
      }
    }
  } catch {
    tasks = [];
    warning = '定时任务配置无法读取，已暂停调度，请检查本机任务文件。';
  }
  const snapshot = () => ({ tasks: structuredClone(tasks).map(task => ({ ...task, running: task.id === runningId })),
    running: !!pending, timezone: 'Asia/Shanghai', warning });
  function persist(next) {
    if (warning) throw new ApiError(warning, 503, 'schedules_unavailable');
    try {
      if (file) {
        mkdirSync(dirname(file), { recursive: true });
        atomicWrite(file, JSON.stringify({ version: 2, tasks: next }, null, 2) + '\n');
      }
    } catch { throw new ApiError('任务保存失败，请检查本机数据目录', 500, 'schedule_save_failed'); }
    tasks = next;
  }
  function find(id) {
    const task = tasks.find(task => task.id === id);
    if (!task) throw new ApiError('定时任务不存在，请刷新列表', 404, 'schedule_not_found');
    return task;
  }
  function arm(delay) {
    clearTimeout(timer);
    if (!started || closed || pending || warning) return;
    const next = Math.min(...tasks.filter(task => task.enabled).map(task => task.nextRunAt));
    if (!Number.isFinite(next)) return;
    timer = setTimeout(() => { void checkDue(); }, delay ?? Math.min(60000, Math.max(1, next - clock()))).unref();
  }
  async function run(id, trigger = 'manual') {
    if (closed) throw new ApiError('服务正在关闭', 503, 'schedule_closed');
    if (pending || isBusy()) throw new ApiError('正在签到，请等待当前执行完成', 409, 'checkin_in_progress');
    const task = structuredClone(find(id)), now = clock();
    const lastRun = { startedAt: now, finishedAt: null, status: 'running', trigger, total: 0, claimed: 0, already: 0, skipped: 0, attention: 0, platforms: [] };
    persist(tasks.map(current => current.id === id ? { ...current, lastRun,
      ...(trigger === 'scheduled' ? { lastScheduledDay: day(now), nextRunAt: nextTraeCheckin(current.time, now) } : {}) } : current));
    runningId = id;
    pending = (async () => {
      let result = lastRun;
      try {
        const data = await execute(task.platforms);
        const accounts = data.accounts, statuses = data.platforms ?? [];
        const attention = accounts.filter(account => !['claimed', 'already', 'skipped', 'no_activity', 'disabled'].includes(account.status)).length;
        const failures = statuses.filter(platform => platform.status === 'failed').length;
        result = { ...result, total: accounts.length, claimed: accounts.filter(account => account.status === 'claimed').length,
          already: accounts.filter(account => account.status === 'already').length,
          skipped: accounts.filter(account => ['skipped', 'no_activity', 'disabled'].includes(account.status)).length,
          attention, status: failures || attention ? 'attention' : 'success',
          platforms: statuses.map(({ platform, status }) => ({ platform, status })) };
      } catch {
        result = { ...result, status: 'failed', message: '签到未完成，请到签到中心核对平台和账号状态。' };
      }
      try { persist(tasks.map(current => current.id === id ? { ...current, lastRun: { ...result, finishedAt: clock() } } : current)); }
      catch { warning = '本次签到已尝试，结果保存失败，请到签到中心核对。'; }
    })();
    try { await pending; } finally { pending = null; runningId = null; arm(); }
    return snapshot();
  }
  async function checkDue() {
    if (closed || pending || warning) return;
    if (isBusy()) { arm(60000); return; }
    const now = clock(), due = tasks.find(task => task.enabled && task.nextRunAt <= now);
    if (!due) { arm(); return; }
    try {
      if (due.lastScheduledDay === day(now)) {
        persist(tasks.map(task => task.id === due.id ? { ...task, nextRunAt: nextTraeCheckin(task.time, now) } : task));
        arm();
      } else await run(due.id, 'scheduled');
    } catch { warning = '自动签到未能启动，请检查任务文件或签到状态。'; }
  }
  return {
    snapshot, checkDue, run,
    create(body) {
      const config = settings(body);
      if (tasks.length >= 50) throw new ApiError('最多保存 50 个签到任务', 400, 'schedule_limit');
      const task = { id: randomUUID(), ...config, nextRunAt: config.enabled ? nextTraeCheckin(config.time, clock()) : null, lastScheduledDay: null, lastRun: null };
      persist([...tasks, task]); arm(); return snapshot();
    },
    update(id, body) {
      const task = find(id);
      if (id === runningId) throw new ApiError('请等待任务执行完成后再修改', 409, 'checkin_in_progress');
      if (!body || Array.isArray(body) || !Object.keys(body).length) throw invalid();
      const config = settings({ name: task.name, enabled: task.enabled, time: task.time, platforms: task.platforms, ...body });
      const timingChanged = config.enabled !== task.enabled || config.time !== task.time;
      const next = { ...task, ...config, nextRunAt: timingChanged ? config.enabled ? nextTraeCheckin(config.time, clock()) : null : task.nextRunAt };
      persist(tasks.map(task => task.id === id ? next : task)); arm(); return snapshot();
    },
    remove(id) {
      find(id);
      if (id === runningId) throw new ApiError('请等待任务执行完成后再删除', 409, 'checkin_in_progress');
      persist(tasks.filter(task => task.id !== id)); arm(); return snapshot();
    },
    start() {
      if (started || closed) return;
      started = true;
      try { persist(tasks); void checkDue(); }
      catch { warning ||= '任务配置保存失败，已暂停调度。'; }
    },
    async close() { closed = true; clearTimeout(timer); await pending; },
  };
}
