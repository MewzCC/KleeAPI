import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rename, appendFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const options = { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true };
const psLiteral = value => "'" + value.replaceAll("'", "''") + "'";
const actionArgs = (script, file) => `"${script}" --config "${file}"`;

export async function loadLocalConfig(file) {
  const config = JSON.parse(await readFile(file, 'utf8'));
  if (config.schema !== 1 || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      ['root', 'node', 'bridge', 'worker', 'watchdog', 'stateDir', 'keyFile', 'gateway', 'powershell', 'tailscale'].some(key => typeof config[key] !== 'string' || !config[key])) throw Error('Invalid local service configuration');
  return { ...config, configFile: resolve(file), taskPath: '\\KleeAPI\\', taskName: 'KleeAPI-SiteBridge' };
}

async function powershell(config, command) {
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  return execute(config.powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], options);
}

function ownedTask(config) {
  return `$ErrorActionPreference='Stop'; $t=Get-ScheduledTask -TaskPath ${psLiteral(config.taskPath)} -TaskName ${psLiteral(config.taskName)} -ErrorAction SilentlyContinue; ` +
    `$owned=$t -and @($t.Actions).Count -eq 1 -and $t.Actions[0].Execute -ieq ${psLiteral(config.node)} -and $t.Actions[0].Arguments -ceq ${psLiteral(config.taskArgs ?? actionArgs(config.worker, config.configFile))} -and $t.Actions[0].WorkingDirectory -ieq ${psLiteral(config.root)}; `;
}

async function getTask(config) {
  const result = await powershell(config, ownedTask(config) + `if(!$t){'missing'}elseif(!$owned){'conflict'}else{[string]$t.State}`);
  return result.stdout.trim();
}

async function manageTask(config, action) {
  const command = ownedTask(config) + `if(!$owned -or $t.State -eq 'Disabled'){throw 'Task ownership/state changed'}; ` +
    (action === 'restart' ? 'Stop-ScheduledTask -InputObject $t; Start-Sleep -Seconds 2; ' : '') + 'Start-ScheduledTask -InputObject $t';
  await powershell(config, command);
}

async function probeBridge(port) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/site-data.json', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) { await response.body?.cancel(); return false; }
    const data = await response.json();
    return data?.version === 2 && Array.isArray(data.models) && Array.isArray(data.channels) && Array.isArray(data.gpt?.accounts);
  } catch { return false; }
}

/** 只修复丢失的本站转发，保留其他端口；不重置登录、路由、ACL 或账号。 */
export async function repairServe(executable, port, run = args => execute(executable, args, options)) {
  const status = JSON.parse((await run(['status', '--json'])).stdout);
  if (status.BackendState !== 'Running') return 'not_running';
  const config = JSON.parse((await run(['serve', 'status', '--json'])).stdout);
  const existing = config.TCP?.[String(port)];
  if (existing?.TCPForward === '127.0.0.1:' + port) return 'running';
  if (existing) return 'conflict';
  await run(['serve', '--bg', '--tcp=' + port, 'tcp://127.0.0.1:' + port]);
  return 'restored';
}

async function ensureGateway(config) {
  try {
    const response = await fetch(config.gateway + '/health', { signal: AbortSignal.timeout(3000) });
    const data = await response.json();
    if (response.ok && data.ok === true && data.name === 'KleeAPI' && data.platform === 'gateway') return 'running';
  } catch {}
  const taskName = 'KleeAPI-Gateway';
  const command = `$ErrorActionPreference='Stop'; $t=Get-ScheduledTask -TaskPath ${psLiteral(config.taskPath)} -TaskName ${psLiteral(taskName)} -ErrorAction SilentlyContinue; ` +
    `if(!$t){'missing'}elseif($t.State -eq 'Disabled'){'disabled'}elseif(@($t.Actions).Count -ne 1 -or $t.Actions[0].Execute -ine ${psLiteral(config.node)} -or $t.Actions[0].Arguments -cne ${psLiteral('"' + join(config.root, 'scripts', 'manager.mjs') + '" start --no-browser')}){'conflict'}elseif($t.State -eq 'Running'){'starting'}else{try{Start-ScheduledTask -InputObject $t; 'starting'}catch{'waiting_for_logon'}}`;
  return (await powershell(config, command)).stdout.trim();
}

export async function checkApiRelay(config, previous = {}, hooks = {}) {
  const target = { ...config, taskName: 'KleeAPI-ApiRelay', taskArgs: '"' + config.apiRelay + '"' };
  const probe = async () => {
    try {
      const response = await fetch('http://127.0.0.1:' + config.relayPort + '/health', { signal: AbortSignal.timeout(3000) });
      const data = await response.json();
      return response.ok && data.ok === true && data.name === 'KleeAPI-api-relay';
    } catch { return false; }
  };
  const relayHealthy = await (hooks.probe ?? probe)();
  const relayTask = await (hooks.getTask ?? (() => getTask(target)))();
  let relayFailures = relayHealthy ? 0 : (Number.isSafeInteger(previous.relayFailures) ? previous.relayFailures : 0) + 1;
  let relayAction = 'none';
  if (!relayHealthy && ['Ready', 'Queued'].includes(relayTask)) relayAction = 'start';
  else if (!relayHealthy && relayTask === 'Running' && relayFailures >= 3) relayAction = 'restart';
  if (relayAction !== 'none') {
    await (hooks.manage ?? (action => manageTask(target, action)))(relayAction);
    relayFailures = 0;
  }
  return { relayHealthy, relayTask, relayFailures, relayAction };
}

export async function runWatchdog(config, hooks = {}) {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const stateFile = join(config.stateDir, 'status.json');
  let previous = {};
  try { previous = JSON.parse(await readFile(stateFile, 'utf8')); } catch {}
  let gateway;
  if (config.manageGatewayAtLogon === true) {
    try { gateway = await (hooks.gateway ?? (() => ensureGateway(config)))(); } catch { gateway = 'unavailable'; }
  }
  let relay;
  if (config.manageApiRelay === true) {
    try { relay = await (hooks.relay ?? (() => checkApiRelay(config, previous)))(); }
    catch { relay = { relayHealthy: false, relayTask: 'unavailable', relayAction: 'none', relayFailures: previous.relayFailures ?? 0 }; }
  }
  const healthy = await (hooks.probe ?? (() => probeBridge(config.port)))();
  const task = await (hooks.getTask ?? (() => getTask(config)))();
  let failures = healthy ? 0 : (Number.isSafeInteger(previous.failures) ? previous.failures : 0) + 1;
  let action = 'none';
  if (!healthy && ['Ready', 'Queued'].includes(task)) action = 'start';
  else if (!healthy && task === 'Running' && failures >= 3) action = 'restart';
  if (action !== 'none') {
    await (hooks.manage ?? (action => manageTask(config, action)))(action);
    failures = 0;
  }
  let tailnet;
  try { tailnet = await (hooks.tailnet ?? (() => repairServe(config.tailscale, config.port)))(); }
  catch { tailnet = 'unavailable'; }
  const state = { checkedAt: new Date().toISOString(), healthy, task, failures, action, tailnet, ...(gateway ? { gateway } : {}), ...relay,
    lastHealthyAt: healthy ? new Date().toISOString() : previous.lastHealthyAt ?? null };
  const temporary = stateFile + '.' + process.pid + '.tmp';
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, stateFile);
  // 日志只写固定状态和动作，不记录响应正文、Key、路径或平台错误。
  if (action !== 'none' || previous.healthy !== healthy || previous.tailnet !== tailnet || (relay && (relay.relayAction !== 'none' || relay.relayHealthy !== previous.relayHealthy))) {
    const log = join(config.stateDir, 'watchdog.log');
    try { if ((await stat(log)).size > 1024 * 1024) await rename(log, log + '.1'); } catch {}
    await appendFile(log, JSON.stringify({ at: state.checkedAt, healthy, task, action, tailnet, ...relay }) + '\n', { mode: 0o600 });
  }
  return state;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const index = process.argv.indexOf('--config');
    if (index < 0 || !process.argv[index + 1]) throw Error('Missing local configuration');
    await runWatchdog(await loadLocalConfig(process.argv[index + 1]));
  } catch { console.error('Site watchdog failed; check the local task configuration.'); process.exitCode = 1; }
}
