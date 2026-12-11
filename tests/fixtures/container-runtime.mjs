import assert from 'node:assert/strict';
import {existsSync,readdirSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';

for(const path of ['/usr/local/lib/node_modules/npm','/usr/local/lib/node_modules/corepack','/usr/local/lib/node_modules/@qoder-ai','/usr/local/include/node','/usr/local/bin/yarn'])
  assert.equal(existsSync(path),false,'Unneeded runtime component: '+path);
assert.equal(typeof process.versions.node,'string');
const root='/usr/local/lib/node_modules/@openai/codex';
assert.equal(JSON.parse(readFileSync(join(root,'package.json'),'utf8')).name,'@openai/codex');
const packages=join(root,'node_modules/@openai');
const native=readdirSync(packages).filter(name=>name.startsWith('codex-linux-'));
assert.equal(native.length,1,'Keep the official native package for this architecture');
const vendor=join(packages,native[0],'vendor');
const targets=readdirSync(vendor);assert.equal(targets.length,1);
const target=join(vendor,targets[0]);
for(const path of ['bin/codex','bin/codex-code-mode-host','codex-resources/voice/manifest.json','codex-resources/voice/runtime.json','codex-resources/voice/bin/codex-voice-host','codex-resources/bwrap'])
  assert.ok(statSync(join(target,path)).isFile(),'Required official Codex resource: '+path);
console.log('Verified Node and complete Codex runtime resources without unrelated CLIs or development tools.');
