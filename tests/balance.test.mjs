import test from 'node:test';
import assert from 'node:assert/strict';
import { balancePercentage, accountEligible, remainingCooldown } from '../frontend/src/modules/balance.ts';

test('Trae cooldown counts down independently of quota and expires automatically',()=>{
  const a={platform:'trae',enabled:true,status:'ready',models:['a'],remaining:100,cooldownUntil:Date.now()+60000};
  assert.equal(accountEligible(a),false);
  assert.equal(remainingCooldown(a,a.cooldownUntil-1200),2);
  assert.equal(remainingCooldown(a,a.cooldownUntil),0);
  assert.equal(accountEligible({...a,cooldownUntil:Date.now()-1}),true);
  assert.equal(accountEligible({...a,platform:'workbuddy'}),true);
});

test('balance progress uses real total quota and keeps decimal accuracy', () => {
  assert.equal(balancePercentage({ remaining: 2799.5476, limit: 3000 }), 93.3);
  assert.equal(balancePercentage({ remaining: 100, limit: 100 }), 100);
  assert.equal(balancePercentage({ remaining: 0, limit: 100 }), 0);
  assert.equal(balancePercentage({ remaining: 0, limit: 0 }), 0);
  assert.equal(balancePercentage({ remaining: 120, limit: 100 }), 100);
});

test('missing, invalid, unlimited or failed quota never invents a percentage', () => {
  for (const account of [{ remaining: 100 }, { remaining: 100, limit: 0 }, { remaining: null, limit: 100 }, { remaining: NaN, limit: 100 }, { remaining: 100, limit: Infinity }, { remaining: 100, limit: -1 }, { unlimited: true, remaining: 100, limit: 100 }, { quotaError: 'offline', remaining: 80, limit: 100 }]) assert.equal(balancePercentage(account), null);
});
test('Codex availability uses confirmed window percentages instead of credit balances',()=>{
 const account={platform:'codex',enabled:true,status:'ready',remaining:null,models:[{id:'codex/test'}],quotaWindows:{fiveHour:{remainingPercent:98},weekly:{remainingPercent:100}}};
 assert.equal(accountEligible(account),true);
 assert.equal(accountEligible({...account,quotaWindows:{fiveHour:{remainingPercent:0},weekly:{remainingPercent:100}}}),false);
 assert.equal(accountEligible({...account,quotaWindows:{fiveHour:null,weekly:null}}),false);
 assert.equal(accountEligible({...account,quotaWindows:{fiveHour:null,weekly:{remainingPercent:80}}}),true);
 assert.equal(accountEligible({...account,quotaError:'offline'}),false);
});
