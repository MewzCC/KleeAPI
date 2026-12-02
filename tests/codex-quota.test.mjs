import test from 'node:test';import assert from 'node:assert/strict';
import {codexQuotaWindows,codexPoolAccount,selectCodexRateLimits} from '../klee-api/Klee-codex-web/quota.mjs';

test('Codex maps official window durations to five-hour and weekly remaining percentages',()=>{
 const windows=codexQuotaWindows({primary:{usedPercent:2,windowDurationMins:300,resetsAt:2000000000},secondary:{usedPercent:12.5,windowDurationMins:10080,resetsAt:2000100000}});
 assert.deepEqual(windows,{fiveHour:{usedPercent:2,remainingPercent:98,resetAt:2000000000000},weekly:{usedPercent:12.5,remainingPercent:87.5,resetAt:2000100000000}});
});
test('Codex classifies a Free account weekly primary by duration without inventing a five-hour quota',()=>{
 assert.deepEqual(codexQuotaWindows({primary:{usedPercent:20,windowDurationMins:10080}}),{fiveHour:null,weekly:{usedPercent:20,remainingPercent:80,resetAt:null}});
 for(const limits of [null,{}, {primary:{usedPercent:NaN,windowDurationMins:300}}, {primary:{usedPercent:110,windowDurationMins:300}}, {primary:{usedPercent:20,windowDurationMins:60}}])assert.deepEqual(codexQuotaWindows(limits),{fiveHour:null,weekly:null});
});
test('Codex pool summary contains plan and quota windows without credential or credit fiction',()=>{
 const account=codexPoolAccount({connected:true,account:{email:'quota@example.com',plan:'pro',accessToken:'private'},models:[{id:'codex/test'}],rateLimits:{primary:{usedPercent:0,windowDurationMins:300},secondary:{usedPercent:5,windowDurationMins:10080}}},1);
 assert.equal(account.platform,'codex');assert.equal(account.plan,'pro');assert.equal(account.nickname,'quota@example.com');assert.equal(account.quotaWindows.fiveHour.remainingPercent,100);assert.equal(account.inFlight,1);assert.equal(account.status,'ready');
 assert.equal(account.remaining,null);assert.equal(account.unlimited,false);assert.equal(JSON.stringify(account).includes('private'),false);
});
test('Codex pool preserves exhausted and unknown quota states and omits signed-out accounts',()=>{
 assert.equal(codexPoolAccount({connected:false}),null);
 const base={connected:true,account:{plan:'free'},models:[{id:'codex/test'}]};
 assert.equal(codexPoolAccount({...base,rateLimits:{primary:{usedPercent:100,windowDurationMins:10080}}}).status,'no_credits');
 const unknown=codexPoolAccount(base);assert.equal(unknown.plan,'free');assert.ok(unknown.quotaError);assert.deepEqual(unknown.quotaWindows,{fiveHour:null,weekly:null});
});
test('Codex selects the explicit account quota bucket even when the historical bucket is empty',()=>{
 const codex={primary:{usedPercent:2,windowDurationMins:300}};
 assert.equal(selectCodexRateLimits({rateLimits:{},rateLimitsByLimitId:{codex}}),codex);
 assert.equal(selectCodexRateLimits({rateLimits:codex}),codex);
});
test('Codex never labels official quota denial or spend limits as ready based only on remaining percentages',()=>{
 const base={connected:true,account:{plan:'plus'},models:[{id:'codex/test'}],rateLimits:{primary:{usedPercent:20,windowDurationMins:300}}};
 for(const state of [{...base,ordinaryUsageAllowed:false},{...base,rateLimits:{...base.rateLimits,spendControlReached:true}},{...base,rateLimits:{...base.rateLimits,rateLimitReachedType:'workspace_member_usage_limit_reached'}}]){
   const account=codexPoolAccount(state);assert.equal(account.status,'no_credits');assert.ok(account.quotaError);assert.equal(account.quotaWindows.fiveHour.remainingPercent,80);
 }
});
