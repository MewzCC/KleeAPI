import { execFile } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir, platform, type, version } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { decodeNativeAuth } from './native-auth.mjs';
import { ApiError } from '../app/http.mjs';

let system;
const clientProfiles = { 1: ['Trae CN'], 2: ['TRAE SOLO CN', 'TraeWork CN'] };
export function traeAppData({platform:os=platform(),env=process.env,home=homedir()}={}) {
  if(os==='win32')return env.APPDATA||join(home,'AppData','Roaming');
  if(os==='darwin')return join(home,'Library','Application Support');
  return env.XDG_CONFIG_HOME&&isAbsolute(env.XDG_CONFIG_HOME)?env.XDG_CONFIG_HOME:join(home,'.config');
}
async function activeLogin(appData, profile) {
  const storage = await readFile(join(appData, profile, 'User', 'globalStorage', 'storage.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  return decodeNativeAuth(storage?.['iCubeAuthInfo://icube.cloudide']);
}
async function localSystem() {
  if (!system) system = (async () => {
    const result = { deviceBrand: '', deviceType: platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'mac' : platform(), osVersion: version() || type(), versions: {} };
    if (platform() !== 'win32') return result;
    const data = await new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$model=(Get-CimInstance Win32_ComputerSystem).Model; $apps=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -Match 'Trae' | Select-Object DisplayName,DisplayVersion; @{model=$model;apps=@($apps)} | ConvertTo-Json -Compress"], { windowsHide: true, timeout: 10000, maxBuffer: 65536 }, (error, stdout) => { try { resolve(error ? {} : JSON.parse(stdout)); } catch { resolve({}); } }));
    result.deviceBrand = data.model || '';
    for (const app of data.apps || []) result.versions[/SOLO|Work/i.test(app.DisplayName) ? 2 : 1] = app.DisplayVersion;
    return result;
  })();
  return system;
}

/** 仅复用本机官方客户端已登录同一账号的注册设备，不借用其他账号或生成新设备。 */
export async function registeredDevice(reqSource, uid, appData = traeAppData()) {
  if (!uid) return;
  const profiles = clientProfiles[reqSource] || [];
  for (const profile of profiles) {
    const base = join(appData, profile);
    const active = await activeLogin(appData, profile);
    // 必须校验当前登录记录，不能用历史设备密钥推断账号。
    if (!active || String(active.userId || '') !== uid || !active.account) continue;
    const logs = (await readdir(join(base, 'logs'), { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && /^\d{8}T\d{6}$/.test(d.name)).sort((a, b) => b.name.localeCompare(a.name));
    for (const dir of logs.slice(0, 3)) {
      const file = join(base, 'logs', dir.name, 'main.log');
      if (!((await stat(file).catch(() => null))?.size <= 8 * 1024 * 1024)) continue;
      const text = await readFile(file, 'utf8').catch(() => '');
      const id = [...text.matchAll(/\[ICDRS\] \(init\) resolve rdid: (\d{6,30})\b/g)].at(-1)?.[1];
      if (id && id !== '0') return id;
    }
  }
}

export function ugDeviceContext({ deviceId, deviceBrand, deviceType, osVersion, appVersion }) {
  const result = { deviceId, deviceBrand, deviceType, osVersion, appVersion };
  for (const key of Object.keys(result)) if (typeof result[key] !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(result[key])) delete result[key];
  return result;
}

export async function localDeviceContext({ reqSource, deviceId }) {
  const { deviceBrand, deviceType, osVersion, versions } = await localSystem();
  return ugDeviceContext({ deviceId, deviceBrand, deviceType, osVersion, appVersion: versions[reqSource] });
}

/** 仅显式同步操作跨来源查找；使用实际登录客户端的来源，不进行失败后的来源轮询。 */
export async function findRegisteredContext(account, appData) {
  const preferred = account.reqSource ?? 2;
  for (const reqSource of [preferred, preferred === 1 ? 2 : 1]) {
    const deviceId = await registeredDevice(reqSource, account.uid, appData);
    if (deviceId) return { reqSource, deviceId };
  }
}

export async function syncDevice(account, appData = traeAppData()) {
  const binding = await findRegisteredContext(account, appData);
  if (!binding) {
    const logins = [];
    for (const profile of Object.values(clientProfiles).flat()) {
      const active = await activeLogin(appData, profile);
      if (active) logins.push({ profile, uid: active.userId });
    }
    if (logins.some(login => login.uid === account.uid)) throw new ApiError('已确认本机登录同一账号，但未读取到官方注册设备。请完全退出并重新打开 TRAE 客户端，等待联网初始化后再同步；设备必须来自运行 KleeAPI 的这台电脑。', 409, 'trae_native_device_not_registered');
    if (logins.length) throw new ApiError(`本机客户端登录账号与所选账号不一致：${logins.map(login => `${login.profile}（UID ${login.uid}）`).join('、')}；所选 UID ${account.uid}。请在运行 KleeAPI 的这台电脑登录所选账号；若刚切换账号，请完全退出并重新打开客户端后再同步。`, 409, 'trae_native_account_mismatch');
    throw new ApiError('未读取到本机官方客户端的有效登录记录。请用运行 KleeAPI 的同一系统用户在本机登录 Trae CN 或 TraeWork，再完全退出并重新打开客户端后同步。'+(platform()==='linux'?'无桌面客户端的 Linux 服务器不能自动注册签到设备；网页登录不能替代本机设备同步。':''),409,'trae_native_device_unavailable');
  }
  return { ...await localDeviceContext(binding), ...binding };
}
