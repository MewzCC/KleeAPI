import test from 'node:test';import assert from 'node:assert/strict';
import {codexPlanName} from '../frontend/src/modules/codex-quota.ts';
test('Codex displays actual plan names and never guesses an unknown subscription',()=>{
 for(const [input,expected] of [['free','Free'],['plus','Plus'],['pro','Pro'],['business','Business'],['enterprise','Enterprise'],['edu','Edu'],['unknown','套餐未知'],[undefined,'套餐未知']])assert.equal(codexPlanName(input),expected);
});
