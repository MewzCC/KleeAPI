import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizePoolQuota } from '../frontend/src/modules/pool-quota.ts';

test('pool quota separates platforms, regions and units and includes depleted accounts', () => {
  const row = { platform: 'qoder', region: 'cn', unit: 'credits', remaining: 80.25, limit: 100 };
  const [qoder, workbuddy] = summarizePoolQuota([
    row, { ...row, remaining: 0, status: 'no_credits' },
    { ...row, region: 'global' }, { ...row, unit: 'tokens' }, { ...row, platform: 'workbuddy' },
  ]);
  assert.equal(qoder.balances.length, 3);
  assert.deepEqual(qoder.balances[0], { region: 'cn', unit: 'credits', known: 2, remaining: 80.25, limit: 200 });
  assert.equal(qoder.unknown, 0);
  assert.equal(workbuddy.balances[0].remaining, 80.25);
});

test('pool quota separates unlimited, stale and unknown balances and does not invent a partial total', () => {
  const account = { platform: 'trae', remaining: 90, limit: 100, unit: '积分' };
  const [trae] = summarizePoolQuota([
    account, { ...account, remaining: 5, limit: null }, { ...account, unlimited: true },
    { ...account, quotaError: 'offline' }, { ...account, enabled: false },
    { ...account, status: 'reauth' }, { ...account, remaining: null },
  ]);
  assert.equal(trae.unlimited, 1);
  assert.equal(trae.unknown, 4);
  assert.equal(trae.balances[0].remaining, 95);
  assert.equal(trae.balances[0].limit, null);
  assert.deepEqual(summarizePoolQuota([]), []);
});

test('GPT adds only confirmed percentages per window, including zero and weekly-only plans', () => {
  const gpt = (fiveHour, weekly) => ({ platform: 'codex', quotaWindows: {
    fiveHour: fiveHour === null ? null : { remainingPercent: fiveHour }, weekly: { remainingPercent: weekly },
  } });
  const [group] = summarizePoolQuota([
    gpt(80, 50), gpt(60, 0), gpt(null, 30), gpt(101, NaN),
    { ...gpt(100, 100), status: 'duplicate' }, { ...gpt(100, 100), enabled: false },
    { ...gpt(100, 100), quotaError: 'offline' },
  ]);
  assert.equal(group.count, 6);
  assert.deepEqual(group.balances.map(b => [b.known, b.remaining, b.limit]), [[2, 140, 200], [3, 80, 300]]);
});
