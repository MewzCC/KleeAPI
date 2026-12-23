import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setAdminPassword } from '../klee-api/app/admin-auth.mjs';

async function readPassword() {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  prompt.on('SIGINT', () => process.exit(1));
  try {
    process.stdout.write('请输入 admin 新密码（输入隐藏，至少 10 个字符）');
    const first = await prompt.question('');
    process.stdout.write('\n请再次输入密码');
    if (first !== await prompt.question('')) throw Error('两次密码不一致');
    return first;
  } finally {
    prompt.close();
    process.stdout.write('\n');
  }
}

try {
  await setAdminPassword(fileURLToPath(new URL('../', import.meta.url)), await readPassword());
  console.log('已设置 admin 密码，请重启 KleeAPI 全部服务。');
} catch (error) {
  console.error('设置失败', error.message);
  process.exitCode = 1;
}
